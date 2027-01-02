import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest, AgentResult, AgentUsage, Job, PlanTask, Role, RunReport } from './types.js';
import { resolveRole } from './config.js';
import { buildPrompt, usesPenpot } from '../prompts.js';
import { artworkFile, artworkOf, lookOf } from './artwork.js';
import { DIRECTIONS } from './directions.js';
import { usesDsDesigner, writeDesignFile, writeDirectionsFile } from './dsDesigner.js';
import { detectIconSet, isKnownSet, loadIcons } from './icons.js';
import { startPictureServer, type PictureServer } from './pictureServer.js';
import { projectNotes } from './projectNotes.js';
import { prepareRoleSkills, packageRoot, detectReact } from './skills.js';
import { hashDirectory, sha256File } from './hash.js';
import { snapshotArtifacts, diffSnapshots, outsideScope } from './scope.js';
import { restoreWorktree, sameTree, treeState, type TreeState } from './git.js';
import { jobDir as resolveJobDir, saveJob } from './jobs.js';
import { lockRole, removeLeftoverLocks, type RoleLock } from './roleLock.js';
import { CONFIG_REL, JOBS_REL, REFERENCES_REL, RULES_REL, WORKTREES_REL } from './config.js';
import { AgentLimitError, AgentProcessError, AgentTimeoutError, runAgent as defaultRunAgent } from '../adapters/index.js';
import { noteFile, placePreviews, readProgress, saveProgress } from './progress.js';
import { clearOpenRoles } from './openRoles.js';
import { writeHandoff } from '../commands/handoff.js';

export interface RoleSpec {
  role: Role;
  allowed: string[];
  task?: PlanTask;
  tasks?: PlanTask[];
  taskId?: string;
  round?: number;
  outputHint?: string;
  sessionId?: string;
  /** Why this role works again, in one line for the chat that leads the job. */
  again?: string;
  /** Why the previous attempt was refused, shown to the next one. */
  refused?: string;
  /** Only the output file was invalid. With a session to resume, the agent corrects the file instead of starting over. */
  fix?: boolean;
  /** Findings of the critic that the designer has to correct. */
  critique?: string;
  /** What ds-designer noticed in the pages, for the critic. */
  hints?: string[];
  previousReview?: { head: string; file: string };
}

export interface RuntimeDeps {
  runAgent?: (req: AgentRequest) => Promise<AgentResult>;
}

interface GuardOutcome {
  spec: RoleSpec;
  ok: boolean;
  text?: string;
  sessionId?: string;
  usage?: AgentUsage;
  durationMs: number;
  error?: string;
  /** Another attempt is useless now, or would open a second chat while the first may still be working. */
  final?: boolean;
  /** The provider's usage limit is reached. */
  limited?: boolean;
  /** The conversation reached its step limit before the task was finished. The next one goes on from the progress note. */
  unfinished?: boolean;
}

interface GuardedBatch {
  violation?: string;
  /** The job worktree is clean again, so the roles may have another attempt. */
  restored?: boolean;
  /** The only problem is a file outside of the job that changed, which may have been the person. */
  onlyOutside?: boolean;
  notes: string[];
  outcomes: GuardOutcome[];
}

function readReferencesHash(referencesDir: string): { hash?: string; error?: string } {
  try {
    return { hash: hashDirectory(referencesDir) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** ds-factory writes here itself. Agent writes to job folders are checked separately. */
const OWN_PATHS = [`${JOBS_REL}/`, `${WORKTREES_REL}/`, 'docs/handoff-current.md'].map((p) => p.replace(/\\/g, '/'));

/**
 * Files in the main checkout that got new content, or lost uncommitted work, since `before`.
 * After a commit by the person, files that became clean are fine.
 */
function mainChanges(before: TreeState, after: TreeState): string[] {
  const moved = before.head !== after.head || before.branch !== after.branch;
  const changed = Object.keys(after.files).filter((p) => after.files[p] !== before.files[p]);
  const lost = moved ? [] : Object.keys(before.files).filter((p) => !(p in after.files));
  return [...changed, ...lost].filter((p) => !OWN_PATHS.some((own) => p.startsWith(own))).sort();
}

/** These roles start before there is any code, so leftovers can only come from a run that was killed. */
const NEEDS_CLEAN_WORKTREE: Role[] = ['planner', 'designer', 'spec-writer'];

function patchPath(logDir: string, specs: RoleSpec[]): string {
  return path.join(logDir, `stray-${specs.map((s) => s.role).join('-')}-${Date.now()}.patch`);
}

/** Live copies in the main checkout. The gate only sees the copies on the job branch. */
function protectedFileHashes(repoRoot: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const rel of [CONFIG_REL, RULES_REL, 'AGENTS.md', 'CLAUDE.md']) {
    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs)) files[rel] = sha256File(abs);
  }
  return files;
}

/** These roles revise their previous output, and a human approves the result. */
const REVISES_OUTPUT: Role[] = ['planner', 'designer'];

/** Chat mode starts a new chat each time, so there the full prompt is always needed. */
function isResumed(job: Job, spec: RoleSpec): boolean {
  return Boolean(spec.sessionId) && resolveRole(job.config, spec.role).mode === 'cli';
}

/**
 * Steps in one conversation of the designer. Every step sends the whole conversation again, so one long conversation
 * costs far more than a few short ones. The design itself stays in the design tool.
 */
export const DESIGN_STEPS = 20;

/** A helper gets longer, because the person may have to answer its permission questions. */
function agentTimeoutMs(mode: 'cli' | 'session'): number {
  const raw = Number(process.env.DS_FACTORY_AGENT_TIMEOUT_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : (mode === 'session' ? 60 : 30) * 60_000;
}

/**
 * Run one or more role agents for the same job, enforcing:
 * - docs/references unchanged (hashed before/after),
 * - protected files in the main checkout unchanged,
 * - main checkout unchanged by every role; ds-factory only reports this, because the person works there too,
 * - worktree unchanged by non-builder roles; what they changed is saved as a patch and taken back,
 * - old output removed first, so a role that writes nothing cannot pass on a leftover file,
 * - job-folder writes limited to the union of the roles' allowed scopes.
 */
export async function runAgentSpecs(
  repoRoot: string,
  job: Job,
  specs: RoleSpec[],
  deps: RuntimeDeps,
): Promise<GuardedBatch> {
  const jobDir = resolveJobDir(repoRoot, job.id);
  const worktree = path.join(repoRoot, job.worktree);
  const referencesDir = path.join(repoRoot, REFERENCES_REL);
  const logDir = path.join(jobDir, 'logs');
  const runAgent = deps.runAgent ?? defaultRunAgent;

  const beforeRefs = readReferencesHash(referencesDir);
  if (beforeRefs.error) {
    return { violation: `references-invalid: ${beforeRefs.error}`, notes: [], outcomes: [] };
  }
  const beforeProtected = protectedFileHashes(repoRoot);
  for (const spec of specs) {
    // A file that is only corrected was refused as it is, so it cannot pass by staying there.
    const correcting = spec.fix === true && isResumed(job, spec);
    if (spec.outputHint && !REVISES_OUTPUT.includes(spec.role) && !correcting) fs.rmSync(spec.outputHint, { force: true });
  }
  if (specs.some((s) => s.role === 'designer') && usesDsDesigner(job) && specs[0].tasks) {
    const icons = lookOf(jobDir).icons ?? detectIconSet(worktree, job.config.project.root) ?? 'lucide';
    writeDesignFile(jobDir, specs[0].tasks, icons);
    if (specs[0].task?.id === DIRECTIONS) writeDirectionsFile(jobDir, specs[0].tasks);
  }
  const beforeArtifacts = snapshotArtifacts(jobDir);
  const outputHash = (spec: RoleSpec): string => (spec.outputHint && fs.existsSync(spec.outputHint) ? sha256File(spec.outputHint) : '');
  // Only intake runs before the worktree exists. Every other role must have one.
  const workdir = !fs.existsSync(worktree) && specs.every((s) => s.role === 'intake') ? repoRoot : worktree;
  const notes: string[] = [];
  const guardWorktree = workdir === worktree && fs.existsSync(worktree) && specs.some((s) => s.role !== 'builder');
  if (fs.existsSync(worktree)) removeLeftoverLocks(worktree);
  let beforeWorktree = guardWorktree ? treeState(worktree) : undefined;
  if (beforeWorktree && specs.some((s) => NEEDS_CLEAN_WORKTREE.includes(s.role)) && (Object.keys(beforeWorktree.files).length > 0 || beforeWorktree.branch !== job.branch)) {
    const patch = patchPath(logDir, specs);
    try {
      restoreWorktree(worktree, { head: beforeWorktree.head, branch: job.branch }, patch);
    } catch (err) {
      return { violation: `worktree-modified: the job worktree has changes that are not from the builder, and it could not be restored: ${(err as Error).message}`, notes, outcomes: [] };
    }
    notes.push(`removed leftover changes from the job worktree, saved as logs/${path.basename(patch)}`);
    beforeWorktree = treeState(worktree);
  }
  const beforeMain = treeState(repoRoot);

  const react = detectReact(worktree, job.config.project.root);
  const tasks = specs[0]?.tasks;
  const where = projectNotes(workdir, job.config.project.root);

  clearOpenRoles(logDir);
  const locks: RoleLock[] = [];
  const nextSteps: string[] = []; // the reviewers start together and share one handoff
  const handoff = (next: string): string => {
    if (!nextSteps.includes(next)) nextSteps.push(next);
    return writeHandoff(repoRoot, job.id, undefined, nextSteps).path;
  };
  const launches = specs.map(async (spec): Promise<GuardOutcome> => {
    const started = Date.now();
    const outcome: GuardOutcome = { spec, ok: false, durationMs: 0 };
    const designTask = spec.role === 'designer' ? spec.task?.id : undefined;
    const outputBefore = outputHash(spec);
    let pictures: PictureServer | undefined;
    try {
      // The critic looks at pictures of a design, not at code, so it needs the design rules and not those for code.
      const critic = spec.role === 'reviewer-design' && spec.task !== undefined;
      // The guide of ds-designer has the same design skills, in versions that fit to it.
      const guided = spec.role === 'designer' && usesDsDesigner(job);
      const skills = guided ? [] : prepareRoleSkills(critic ? 'designer' : spec.role, jobDir, { react: spec.role === 'builder' && react, stack: job.config.project.stack, root: packageRoot() }).filter((s) => !critic || s.name === 'frontend-design');
      const artwork = artworkOf(repoRoot, jobDir);
      const look = lookOf(jobDir);
      const projectIcons = detectIconSet(worktree, job.config.project.root);
      const icons = look.icons ?? projectIcons ?? 'lucide';
      if (designTask && (artwork.length > 0 || isKnownSet(icons)) && usesPenpot(job, spec.task!)) {
        pictures = await startPictureServer(
          (name) => {
            const item = artwork.find((a) => a.name === name);
            return item && artworkFile(repoRoot, jobDir, item); // looked up again, because the designer may make it during the run
          },
          isKnownSet(icons) ? (names) => loadIcons(icons, names) : undefined,
        );
      }
      const prompt = buildPrompt({
        role: spec.role,
        repoRoot,
        job,
        jobDir,
        worktree,
        referencesDir,
        skills,
        task: spec.task,
        tasks: spec.tasks ?? tasks,
        taskId: spec.taskId ?? spec.task?.id,
        round: spec.round ?? job.round,
        outputPath: spec.outputHint,
        react,
        refused: spec.refused,
        fix: spec.fix,
        resumed: isResumed(job, spec),
        notes: where,
        previousReview: spec.previousReview,
        artwork,
        icons,
        ...(projectIcons ? { projectIcons } : {}),
        ...(look.effect ? { effect: look.effect } : {}),
        ...(pictures ? { pictureUrl: pictures.url } : {}),
        ...(spec.critique ? { critique: spec.critique } : {}),
        ...(spec.hints ? { hints: spec.hints } : {}),
        ...(designTask ? { progress: readProgress(jobDir, designTask) } : {}),
      });
      const resolved = resolveRole(job.config, spec.role);
      if (!fs.existsSync(workdir)) throw new Error(`Job worktree is missing: ${job.worktree}`);
      const lock = lockRole({
        harness: resolved.harnessName,
        mode: resolved.mode,
        role: spec.role,
        worktree,
        jobId: job.id,
        logDir,
        allowed: spec.allowed,
        extraArgs: resolved.extraArgs,
        designTool: job.config.design.tool,
        ...(designTask ? { maxSteps: DESIGN_STEPS } : {}),
      });
      if (lock) locks.push(lock);
      const req: AgentRequest = {
        role: spec.role,
        ...(designTask ? { taskId: designTask } : {}),
        prompt,
        cwd: workdir,
        harness: resolved.harnessName,
        mode: resolved.mode,
        command: resolved.command,
        extraArgs: [...resolved.extraArgs, ...(lock?.args ?? [])],
        modelId: resolved.modelId,
        ...(resolved.sessionCommand ? { sessionCommand: resolved.sessionCommand } : {}),
        ...(resolved.mode === 'session' ? { openChat: resolved.openChat, handoff } : {}),
        ...(resolved.mode === 'session' && !resolved.sessionCommand
          ? { lead: { jobId: job.id, cwd: repoRoot, extraArgs: resolved.extraArgs, ...(designTask ? { progress: noteFile(jobDir, designTask) } : {}), ...(spec.again ? { again: spec.again } : {}) } }
          : {}),
        ...(spec.sessionId ? { sessionId: spec.sessionId } : {}),
        timeoutMs: agentTimeoutMs(resolved.mode),
        logDir,
        ...(spec.outputHint ? { outputPath: spec.outputHint } : {}),
        ...(guided ? { picturesLater: true } : {}),
      };
      const result = await runAgent(req);
      outcome.ok = true;
      outcome.text = result.text;
      outcome.sessionId = result.sessionId;
      outcome.usage = result.usage;
      if (designTask) {
        // The step with the summary may not be counted as one of the allowed steps.
        outcome.unfinished = (result.report?.steps ?? 0) >= DESIGN_STEPS - 1 && outputHash(spec) === outputBefore;
        if (result.report) saveProgress(jobDir, designTask, result.report, outcome.unfinished ? 'it reached its step limit.' : 'the agent said it was done.');
        if (!outcome.unfinished && !guided) placePreviews(jobDir, designTask);
      }
    } catch (err) {
      outcome.ok = false;
      outcome.error = (err as Error).message;
      outcome.limited = err instanceof AgentLimitError;
      outcome.final = outcome.limited || (err instanceof AgentTimeoutError && resolveRole(job.config, spec.role).mode === 'session');
      const report: RunReport | undefined = err instanceof AgentProcessError || err instanceof AgentTimeoutError ? err.report : undefined;
      if (report?.steps) outcome.usage = { tokens: report.tokens, costUsd: report.costUsd };
      if (designTask && report) saveProgress(jobDir, designTask, report, outcome.error.split('\n')[0].slice(0, 300));
    } finally {
      await pictures?.close();
    }
    outcome.durationMs = Date.now() - started;
    return outcome;
  });

  const outcomes = await Promise.all(launches);
  for (const lock of locks) lock.release();

  // Metrics: every attempt is recorded, including failed ones.
  for (const outcome of outcomes) {
    job.metrics.push({
      role: outcome.spec.role,
      stage: job.stage,
      startedAt: new Date(Date.now() - outcome.durationMs).toISOString(),
      seconds: Math.round(outcome.durationMs / 100) / 10,
      ...(outcome.usage?.tokens !== undefined ? { tokens: outcome.usage.tokens } : {}),
      ...(outcome.usage?.costUsd !== undefined ? { costUsd: outcome.usage.costUsd } : {}),
    });
  }
  saveJob(repoRoot, job);

  // First, so that no violation leaves code behind for the next attempt.
  let stray: { violation: string; restored: boolean } | undefined;
  if (beforeWorktree && !sameTree(beforeWorktree, treeState(worktree))) {
    const what = 'worktree-modified: a non-builder role changed the git worktree';
    const patch = patchPath(logDir, specs);
    try {
      restoreWorktree(worktree, beforeWorktree, patch);
      stray = { violation: `${what}. The changes were taken back and saved as logs/${path.basename(patch)}.`, restored: true };
    } catch (err) {
      stray = { violation: `${what}, and it could not be restored: ${(err as Error).message}`, restored: false };
    }
  }

  // References check.
  const afterRefs = readReferencesHash(referencesDir);
  if (afterRefs.error) return { violation: `references-invalid: ${afterRefs.error}`, notes, outcomes };
  if (afterRefs.hash !== beforeRefs.hash) {
    return { violation: 'references-modified: docs/references changed during an agent run', notes, outcomes };
  }

  const violations = outsideScope(diffSnapshots(beforeArtifacts, snapshotArtifacts(jobDir)).changed, specs.flatMap((s) => s.allowed));
  const onlyOutside = !stray && violations.length === 0;

  const protectedDiff = diffSnapshots(beforeProtected, protectedFileHashes(repoRoot)).changed;
  if (protectedDiff.length > 0) {
    return { violation: `protected-modified: ${protectedDiff.join(', ')} changed during an agent run.`, onlyOutside, notes, outcomes };
  }

  // Main checkout.
  const afterMain = treeState(repoRoot);
  const mainDiff = mainChanges(beforeMain, afterMain);
  if (mainDiff.length > 0) {
    return {
      violation: `main-modified: files in the main project folder changed during an agent run: ${mainDiff.join(', ')}. ds-factory did not touch them.`,
      onlyOutside,
      notes,
      outcomes,
    };
  }
  if (beforeMain.head !== afterMain.head) {
    notes.push(`the main project folder moved to another commit while ${specs.map((s) => s.role).join(' and ')} ran. If that was not you, check it.`);
  }

  // Job-folder write scope check.
  if (violations.length > 0) {
    return {
      violation: `agent-scope: an agent wrote outside its allowed artifacts: ${violations.join(', ')}`,
      notes,
      outcomes,
    };
  }

  return { ...stray, notes, outcomes };
}
