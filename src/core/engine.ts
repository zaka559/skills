import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CriticState, Direction, IntakeResult, Job, Missing, PlanTask, Role, Stage } from './types.js';
import { ROLES, RUNNABLE_STAGES, WAITING_STAGES, TERMINAL_STAGES } from './types.js';
import { loadConfig, REFERENCES_REL, resolveRole } from './config.js';
import { jobDir, jobType, listJobs, loadJob, resolveJob, saveJob } from './jobs.js';
import { writeFileAtomic } from './fs.js';
import { createWorktree, ensureWorktree, headSha, isAncestor, isGitRepo, repoRootOf } from './git.js';
import { listFilesRecursive, sha256File } from './hash.js';
import { ARTWORK_DIR, artworkFile, artworkOf } from './artwork.js';
import { lookOf } from './artwork.js';
import { DIRECTIONS, directionsTask, movementDir } from './directions.js';
import { keepDesign } from './designs.js';
import { boardFiles, jobReferences } from './references.js';
import { checkDirectionPages, checkTaskPages, DsDesignerError, dsDesignerProblem, dsDesignerState, PageProblems, usesDsDesigner, type TaskPages } from './dsDesigner.js';
import {
  MAX_PLAN_CODE_LINES,
  DIRECTION_IDS,
  hasSummary,
  missingReferenceNotes,
  parseArtwork,
  parseEffect,
  parseIcons,
  parseDecision,
  parseDirections,
  parseIntake,
  parsePlan,
  parseVerdict,
  planCodeLines,
  validateDesignNotes,
  validateTaskOutput,
} from './contracts.js';
import { verifyDesignApprovals } from './approvals.js';
import { approvedHashLine } from '../prompts.js';
import { runAgentSpecs, type RuntimeDeps, type RoleSpec } from './runRole.js';
import { findMissing, missingLine, phoneStart, realComputer, type ReadinessDeps } from './readiness.js';
import { clearProgress, missingPreviews, noteProblem, readProgress, recoverStopped } from './progress.js';
import { CANNOT_RUN, runGate, type GateDeps } from '../quality/gate.js';
import { takeMoments, type MomentTaker } from '../quality/motion.js';
import { narrowProblems, type NarrowCheck } from '../quality/narrow.js';
import { chromiumInstalled } from '../quality/browser.js';
import { deliverJob, ensureDraftPr } from '../delivery/deliver.js';
import { acquireRunLock, withJobLockAsync } from './lock.js';
import { writeHandoff } from '../commands/handoff.js';
import {
  githubProblems,
  githubReady,
  discoverGithubJobs,
  pollNeedsInfo,
  postIssueComment,
  setIssueLabel,
  LABEL_FACTORY,
  LABEL_NEEDS_INFO,
  LABEL_NEEDS_DESIGN,
  LABEL_NEEDS_HUMAN,
} from '../sources/github.js';

interface EngineDeps extends RuntimeDeps {
  takeMoments?: MomentTaker;
  checkNarrow?: NarrowCheck;
  readiness?: ReadinessDeps;
  browserRunner?: GateDeps['browserRunner'];
  gateDeps?: Omit<GateDeps, 'browserRunner'>;
}

function gateDepsOf(deps: EngineDeps): GateDeps {
  return { ...(deps.gateDeps ?? {}), ...(deps.browserRunner ? { browserRunner: deps.browserRunner } : {}) };
}

/** Keep GitHub labels in sync with the job stage (best effort, never throws). */
export function syncGithubLabels(repoRoot: string, job: Job, prevStage: Stage | undefined): void {
  if (job.source !== 'github' || job.issue === undefined || job.deliveryMode !== 'github') return;
  const add: string[] = [];
  const remove: string[] = [];
  const has = (s: Stage | undefined, name: string): boolean => s === name;
  const designStage = (s: Stage | undefined): boolean => s === 'plan-review' || s === 'direction-review' || s === 'design-review' || s === 'final-review';
  if (has(job.stage, 'needs-info') && prevStage !== 'needs-info') add.push(LABEL_NEEDS_INFO);
  if (prevStage === 'needs-info' && job.stage !== 'needs-info') remove.push(LABEL_NEEDS_INFO);
  if (designStage(job.stage) && !designStage(prevStage)) add.push(LABEL_NEEDS_DESIGN);
  if (designStage(prevStage) && !designStage(job.stage)) remove.push(LABEL_NEEDS_DESIGN);
  if (has(job.stage, 'needs-human') && prevStage !== 'needs-human') add.push(LABEL_NEEDS_HUMAN);
  if (prevStage === 'needs-human' && job.stage !== 'needs-human') remove.push(LABEL_NEEDS_HUMAN);
  if (add.length === 0 && remove.length === 0) return;
  try {
    setIssueLabel(repoRoot, job.issue, { add, remove });
  } catch {
    /* best effort */
  }
}

function ghComment(repoRoot: string, job: Job, body: string): void {
  if (job.source !== 'github' || job.issue === undefined || job.deliveryMode !== 'github') return;
  try {
    postIssueComment(repoRoot, job.issue, body);
  } catch {
    /* best effort */
  }
}

function transition(repoRoot: string, job: Job, stage: Stage): void {
  const prev = job.stage;
  job.stage = stage;
  delete job.error;
  delete job.resumeStage;
  // A rejection keeps its reason, and needs-info keeps its question fields.
  if (stage !== 'rejected') delete job.reason;
  if (stage !== 'needs-info') {
    delete job.question;
    delete job.questionAt;
    delete job.questionMarker;
  }
  saveJob(repoRoot, job);
  syncGithubLabels(repoRoot, job, prev);
}

interface EscalateOpts {
  resumeStage?: Stage;
  error?: string;
  question?: string;
}

function escalate(repoRoot: string, job: Job, reason: string, opts: EscalateOpts = {}): void {
  const prev = job.stage;
  job.stage = 'needs-human';
  job.reason = reason;
  if (opts.error !== undefined) job.error = opts.error;
  else delete job.error;
  if (opts.question !== undefined) job.question = opts.question;
  else delete job.question;
  if (opts.resumeStage) job.resumeStage = opts.resumeStage;
  else delete job.resumeStage;
  saveJob(repoRoot, job);
  try {
    writeHandoff(repoRoot, job.id, `dumbzone/needs-human: ${reason}${opts.error ? ` — ${opts.error}` : ''}`);
  } catch {
    /* best effort */
  }
  syncGithubLabels(repoRoot, job, prev);
  const lines = [`ds-factory needs a human: \`${reason}\`.`];
  if (opts.question) lines.push('', `QUESTION: ${opts.question}`);
  else if (opts.error) lines.push('', opts.error.slice(0, 1500));
  ghComment(repoRoot, job, lines.join('\n'));
}

interface SingleResult<T> {
  ok: boolean;
  value?: T;
  violation?: string;
  error?: string;
  /** A limit or a broken tool ended the work, not a mistake of the agent. */
  stop?: 'usage-limit' | 'token-limit' | 'ds-designer' | 'page-problems';
  question?: string;
}

/** Most design tasks need less than half of this. */
const MAX_TASK_TOKENS = 3_000_000;
/** For harnesses that do not count tokens. */
const MAX_CONVERSATIONS = 10;
/** How often the critic may send a design back before the person sees it. */
export const CRITIC_ROUNDS = 2;

/** How often ds-designer may send pages back before the job stops for the person. */
const PAGE_CORRECTIONS = 2;

/** What one design task has used, over all its corrections. */
interface Spent {
  tokens: number;
  conversations: number;
}

/** Says which model works, because a run that was started from a chat may still use the models of the config. */
function modelLine(job: Job, role: Role): string {
  const { mode, harnessName, modelId } = resolveRole(job.config, role);
  return mode === 'cli' ? `${role} runs with ${modelId} (${harnessName}, from the config)` : `${role} runs with the model of its own chat (${harnessName})`;
}

/** For one line of text. */
const brief = (text: string, max = 300): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}...` : line;
};

/** The first thing that a critic or a reviewer found. */
function firstFinding(file: string): string {
  const md = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const findings = /^##+ .*Findings[^\n]*\n([\s\S]*)/im.exec(md)?.[1] ?? md.replace(/^## Summary[^\n]*\n(?:[^#\n][^\n]*\n|\n(?=[-* ]))*/im, '');
  const first = brief((/^\s*(?:1[.)]|-)\s+(.+)/m.exec(findings)?.[1] ?? '').replace(/\*\*/g, ''), 200);
  return first && !/[.!?]$/.test(first) ? `${first}.` : first;
}

const millions = (tokens: number): string => `${(tokens / 1_000_000).toFixed(1)} million`;

/** Hands a run that did not work to the person. A retry starts the same stage again. */
function escalateRun(repoRoot: string, job: Job, res: SingleResult<unknown>, resumeStage: Stage): void {
  escalate(repoRoot, job, res.stop ?? (res.violation ? 'agent-violation' : 'agent-error'), {
    error: res.violation ?? res.error,
    ...(res.question ? { question: res.question } : {}),
    resumeStage,
  });
}

/** What the person reads when files changed that no agent may touch. Finished work is kept for the retry. */
function keepWork(job: Job, batch: { violation?: string; onlyOutside?: boolean }, spec: RoleSpec, finished: boolean): string {
  const file = spec.outputHint;
  if (!batch.onlyOutside) return batch.violation!;
  if (!finished || !file || !fs.existsSync(file)) return `${batch.violation} If these are your own edits, run retry.`;
  job.keptWork = { role: spec.role, ...(spec.task ? { task: spec.task.id } : {}), hash: sha256File(file) };
  return `${batch.violation} If these are your own edits, run retry: the finished work of the ${spec.role} is kept and only checked.`;
}

/** Counts once. What was changed since then is no finished work. */
function takeKeptWork(job: Job, spec: RoleSpec): boolean {
  const kept = job.keptWork;
  delete job.keptWork;
  return kept !== undefined && kept.role === spec.role && kept.task === spec.task?.id && spec.outputHint !== undefined && fs.existsSync(spec.outputHint) && sha256File(spec.outputHint) === kept.hash;
}

async function runSingleWithValidation<T>(
  repoRoot: string,
  job: Job,
  spec: RoleSpec,
  deps: EngineDeps,
  validate: () => T | Promise<T>,
  log: (line: string) => void,
  spent: Spent = { tokens: 0, conversations: 0 },
): Promise<SingleResult<T>> {
  let lastError = '';
  let attempt = 0;
  let corrections = 0;
  let failed = false;
  const maxTokens = job.config.design.max_tokens ?? MAX_TASK_TOKENS;
  if (takeKeptWork(job, spec)) {
    log(`[${job.id}] the ${spec.role} had finished before the job stopped, so its work is only checked`);
    try {
      return { ok: true, value: await validate() };
    } catch (err) {
      lastError = (err as Error).message;
      if (err instanceof DsDesignerError) return { ok: false, stop: 'ds-designer', error: lastError };
      spec.refused = lastError;
      failed = true;
    }
  }
  while (attempt < 2) {
    const task = spec.role === 'designer' ? spec.task?.id : undefined;
    // Correcting a file costs little, so a finished design is not held up by the limit.
    if (task && !spec.fix && (spent.tokens >= maxTokens || spent.conversations >= MAX_CONVERSATIONS)) {
      return {
        ok: false,
        stop: 'token-limit',
        error: `Design task ${task}: ${spent.conversations} conversations, ${spent.tokens} tokens, limit ${maxTokens} (design.max_tokens in .ds-factory/config.yaml, for new jobs).${lastError ? `\nLast problem: ${lastError}` : ''}`,
        question: `Design task ${task} used ${millions(spent.tokens)} tokens and is not finished. Its progress is saved. Do you want to go on? A retry continues where it stopped, with the same limit again.`,
      };
    }
    if (failed) log(`[${job.id}] ${corrections ? `${spec.role} corrects its pages (${corrections} of at most ${PAGE_CORRECTIONS})` : `retrying ${spec.role} once after failure`}: ${lastError.split('\n')[0]}`);
    if (failed) spec.again = `The last work of the ${spec.role} was not accepted: ${brief(lastError)}`;
    failed = false;
    log(`[${job.id}] ${modelLine(job, spec.role)}`);
    const batch = await runAgentSpecs(repoRoot, job, [spec], deps);
    // The limit is for runs without a person. In a chat the person sees the work and can stop it.
    if (resolveRole(job.config, spec.role).mode !== 'session') spent.tokens += batch.outcomes[0]?.usage?.tokens ?? 0;
    spent.conversations += 1;
    for (const note of batch.notes) log(`[${job.id}] ${note}`);
    if (batch.violation) {
      if (!batch.restored || attempt > 0) {
        const violation = keepWork(job, batch, spec, batch.outcomes[0]?.ok === true && !batch.outcomes[0].unfinished);
        return { ok: false, violation, error: violation };
      }
      lastError = batch.violation;
      spec.refused = batch.violation;
      spec.fix = false;
      attempt += 1;
      failed = true;
      continue;
    }
    const outcome = batch.outcomes[0];
    if (outcome?.ok && outcome.unfinished) {
      log(`[${job.id}] ${spec.role} goes on with ${task} in a new conversation (${millions(spent.tokens)} tokens so far)`);
      delete spec.sessionId;
      spec.fix = false;
      continue;
    }
    if (!outcome || !outcome.ok) {
      lastError = outcome?.error ?? `${spec.role} produced no output`;
      if (outcome?.limited) return { ok: false, stop: 'usage-limit', error: lastError };
      if (outcome?.final) break;
      attempt += 1;
      failed = true;
      // The session may be gone or too full. The next attempt starts a new one with the full prompt.
      delete spec.sessionId;
      if (spec.role === 'builder') delete job.builderSessionId;
      continue;
    }
    if (outcome.sessionId) {
      spec.sessionId = outcome.sessionId;
      if (spec.role === 'builder') job.builderSessionId = outcome.sessionId;
    }
    try {
      const value = await validate();
      return { ok: true, value };
    } catch (err) {
      lastError = (err as Error).message;
      if (err instanceof DsDesignerError) return { ok: false, stop: 'ds-designer', error: lastError };
      spec.refused = lastError;
      spec.fix = true;
      if (task) noteProblem(jobDir(repoRoot, job.id), task, lastError);
      failed = true;
      if (!(err instanceof PageProblems)) attempt += 1;
      else if (++corrections > PAGE_CORRECTIONS) return { ok: false, stop: 'page-problems', error: lastError };
    }
  }
  return { ok: false, error: lastError || `${spec.role} failed` };
}

function worktreeAbs(repoRoot: string, job: Job): string {
  return path.resolve(repoRoot, job.worktree);
}

function planTasksOf(jobDirAbs: string, job: Job): PlanTask[] {
  return parsePlan(fs.readFileSync(path.join(jobDirAbs, 'plan.md'), 'utf8'), usesDsDesigner(job));
}

async function handleIntake(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  const dir = jobDir(repoRoot, job.id);
  const res = await runSingleWithValidation<IntakeResult>(
    repoRoot,
    job,
    { role: 'intake', allowed: ['intake.md'], outputHint: path.join(dir, 'intake.md') },
    deps,
    () => {
      const md = fs.readFileSync(path.join(dir, 'intake.md'), 'utf8');
      if (!hasSummary(md)) throw new Error('intake.md must contain a "## Summary" heading');
      return parseIntake(md);
    },
    log,
  );
  if (!res.ok || !res.value) return escalateRun(repoRoot, job, res, 'intake');
  const intake = res.value;
  if (intake.decision === 'ACCEPT') {
    const wt = worktreeAbs(repoRoot, job);
    if (!fs.existsSync(wt)) {
      try {
        createWorktree({ repoRoot, worktreeRel: job.worktree, branch: job.branch, baseSha: job.baseSha });
      } catch (err) {
        return escalate(repoRoot, job, 'worktree-create-failed', { error: (err as Error).message, resumeStage: 'intake' });
      }
    }
    job.risk = intake.risk;
    job.surfaces = intake.surfaces;
    job.scope = intake.scope;
    job.designKind = intake.design_kind;
    if (job.typeBy !== 'you') {
      job.type = intake.type ?? 'design';
      job.typeBy = 'intake';
      if (intake.type && intake.type_reason) job.typeReason = intake.type_reason;
      else delete job.typeReason;
    }
    transition(repoRoot, job, 'plan');
    ghComment(
      repoRoot,
      job,
      [
        'ds-factory intake: **ACCEPT**',
        '',
        `- Risk: ${intake.risk}`,
        `- Surfaces: ${intake.surfaces.join(', ') || 'none'}`,
        `- Type: ${job.type}${job.typeReason ? ` (${job.typeReason})` : ''}`,
        `- Design kind: ${intake.design_kind}`,
        `- Scope: ${intake.scope || '(not stated)'}`,
        '',
        job.type === 'develop'
          ? 'The plan is being prepared. There is no design step. A human must approve the plan locally before code is written.'
          : 'Design plan is being prepared. A human must approve the plan and each design task locally before code is written.',
      ].join('\n'),
    );
    return;
  }
  if (intake.decision === 'NEEDS-INFO') {
    const questions = intake.questions ?? [];
    job.question = questions.join('\n');
    job.questionAt = new Date().toISOString();
    job.questionMarker = `<!-- ds-factory:question:${job.id}:${randomBytes(6).toString('hex')} -->`;
    transition(repoRoot, job, 'needs-info');
    ghComment(
      repoRoot,
      job,
      [
        'ds-factory intake needs more information before planning:',
        '',
        ...questions.map((q, i) => `${i + 1}. ${q}`),
        '',
        'Reply on this issue (issue author or repository operator) to continue.',
        '',
        job.questionMarker,
      ].join('\n'),
    );
    return;
  }
  // REJECT
  job.reason = intake.reason ?? 'Rejected at intake';
  delete job.question;
  delete job.questionAt;
  delete job.questionMarker;
  transition(repoRoot, job, 'rejected');
  ghComment(repoRoot, job, `ds-factory intake: **REJECT**\n\n${job.reason}`);
  if (job.source === 'github' && job.issue !== undefined) {
    try {
      setIssueLabel(repoRoot, job.issue, { remove: [LABEL_FACTORY, LABEL_NEEDS_INFO] });
    } catch {
      /* best effort */
    }
  }
}

/** Before an agent works, because without ds-designer its work could not be checked. */
function stopWithoutDsDesigner(repoRoot: string, job: Job): boolean {
  const problem = usesDsDesigner(job) ? dsDesignerProblem(dsDesignerState()) : undefined;
  if (problem) escalate(repoRoot, job, 'ds-designer', { error: problem, resumeStage: job.stage });
  return problem !== undefined;
}

/** Before an agent works, because without pictures of the finished app nobody can compare it with the design. */
function stopWithoutPictures(repoRoot: string, job: Job, deps: EngineDeps): boolean {
  if (!usesDsDesigner(job)) return false;
  if (job.config.project.dev === undefined) {
    // The person may have added it since this job was created.
    const { project } = loadConfig(repoRoot);
    if (project.dev === undefined) {
      escalate(repoRoot, job, 'no-start-command', {
        error: 'project.dev is missing in .ds-factory/config.yaml',
        question: 'How is this app started? Without that, nobody can compare the finished app with the design. In .ds-factory/config.yaml, under "project", add for example:  dev: { command: "npm run dev -- --port {port}", url: "http://localhost:{port}" }  If the app cannot be opened in a browser, write  dev: false  instead. Then try again.',
        resumeStage: job.stage,
      });
      return true;
    }
    job.config.project = project;
  }
  const browser = job.config.project.dev && !gateDepsOf(deps).browserRunner ? chromiumInstalled() : undefined;
  if (browser && !browser.ok) escalate(repoRoot, job, 'browser-unavailable', { error: browser.detail, resumeStage: job.stage });
  return browser?.ok === false;
}

/** What the build needs and this computer does not have. */
const missingForBuild = (repoRoot: string, job: Job, deps: EngineDeps): Promise<Missing[]> => {
  // A test that brings its own browser needs no Chromium.
  const computer = deps.readiness ?? (gateDepsOf(deps).browserRunner ? { ...realComputer, chromium: () => true } : realComputer);
  return findMissing(job.config, repoRoot, computer, true);
};

/** Before the builder works, because without these tools nobody can build or check the app. */
async function stopWithoutTools(repoRoot: string, job: Job, deps: EngineDeps): Promise<boolean> {
  const missing = await missingForBuild(repoRoot, job, deps);
  delete job.missing;
  if (missing.length === 0) return false;
  escalate(repoRoot, job, 'tools-missing', {
    question: `The build cannot start yet. Missing on this computer:\n${missing.map((m) => `- ${missingLine(m)}`).join('\n')}\nThen try again. Your approvals are saved.`,
    resumeStage: 'build',
  });
  return true;
}

async function handlePlan(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  if (stopWithoutDsDesigner(repoRoot, job) || stopWithoutPictures(repoRoot, job, deps)) return;
  const dir = jobDir(repoRoot, job.id);
  const res = await runSingleWithValidation<PlanTask[]>(
    repoRoot,
    job,
    { role: 'planner', allowed: ['plan.md'], outputHint: path.join(dir, 'plan.md') },
    deps,
    () => {
      const md = fs.readFileSync(path.join(dir, 'plan.md'), 'utf8');
      if (!hasSummary(md)) throw new Error('plan.md must contain a "## Summary" heading');
      const code = planCodeLines(md);
      if (code > MAX_PLAN_CODE_LINES) {
        throw new Error(`plan.md contains ${code} lines of code; at most ${MAX_PLAN_CODE_LINES} are allowed. Describe the work and leave the code to the builder`);
      }
      const tasks = parsePlan(md, usesDsDesigner(job), job.config.project.type === 'mobile-app');
      const noTool = jobType(job) === 'design' ? tasks.find((t) => !t.tool) : undefined;
      if (noTool) throw new Error(`task ${noTool.id} missing tool`);
      if (usesDsDesigner(job) && job.config.project.dev && !tasks.some((t) => t.app_routes.length > 0)) {
        throw new Error('no task has app_routes. Name the path where the finished app shows each page, because it is compared with the design there');
      }
      if (jobType(job) === 'design') {
        const references = path.join(repoRoot, REFERENCES_REL);
        parseIcons(md);
        parseEffect(md);
        const lost = parseArtwork(md).find((a) => a.file && !artworkFile(repoRoot, dir, a));
        if (lost) throw new Error(`artwork ${lost.name}: docs/references/${lost.file} is not a PNG, JPG or WebP picture. Leave "file" out when there is no such picture`);
        const silent = missingReferenceNotes(md, jobReferences(listFilesRecursive(references), job.references), boardFiles(dir, job)?.references);
        if (silent.length > 0) throw new Error(`"## References" in plan.md says nothing about: ${silent.join(', ')}`);
      }
      return tasks;
    },
    log,
  );
  if (!res.ok || !res.value) return escalateRun(repoRoot, job, res, 'plan');
  const tasks = res.value;
  clearProgress(dir); // the tasks may be different ones now
  const missing = await missingForBuild(repoRoot, job, deps);
  if (missing.length > 0) job.missing = missing;
  else delete job.missing;
  transition(repoRoot, job, 'plan-review');
  ghComment(
    repoRoot,
    job,
    [
      'ds-factory plan is ready for human approval.',
      '',
      ...tasks.map((t) => `- **${t.id}** ${t.title}`),
      '',
      `Approve locally: \`ds-factory approve ${job.id}\` or request changes: \`ds-factory request-changes ${job.id} -m "..."\``,
    ].join('\n'),
  );
}

/** Pictures that nobody added yet may be made by the designer, but only in its first run. */
function missingArtwork(repoRoot: string, dir: string): string[] {
  return artworkOf(repoRoot, dir).filter((a) => !a.path).map((a) => `${ARTWORK_DIR}/${a.name}.*`);
}

/**
 * Files that the designer may write. With ds-designer these are all files of its task, but not those of ds-factory and of
 * the person there. Its own checks leave pictures in design/.check/.
 */
function designerScope(repoRoot: string, dir: string, job: Job, id: string, first: boolean): string[] {
  const rel = `design/${id}`;
  if (usesDsDesigner(job)) return [`${rel}/**`, 'design/.check/**', ...['approval.json', 'feedback-*.md', 'critique-*.md'].map((name) => `!${rel}/${name}`)];
  // Pencil keeps the editable design in a .pen file, which the config notes ask to save here.
  return [`${rel}/notes.md`, `${rel}/previews/**`, `${rel}/*.pen`, ...(first ? missingArtwork(repoRoot, dir) : [])];
}

/** The notes and pictures of a design task, or of the three directions. */
function checkDesignFiles(dir: string, id: string): string {
  const name = id === DIRECTIONS ? 'The three directions' : `Design task ${id}`;
  const taskDir = path.join(dir, 'design', id);
  const missing = missingPreviews(dir, id);
  if (missing.length > 0) throw new Error(`${name} previews are missing: ${missing.join('; ')}`);
  const check = validateTaskOutput(taskDir);
  if (!check.ok) throw new Error(`${name} output is invalid: ${check.errors.join('; ')}`);
  const notes = fs.readFileSync(path.join(taskDir, 'notes.md'), 'utf8');
  const notesCheck = validateDesignNotes(notes);
  if (!notesCheck.ok) throw new Error(`${name} notes are invalid: ${notesCheck.errors.join('; ')}`);
  return notes;
}

/** One design is the default. Only when the config asks for three, and only for a new look before anything was designed. */
export function needsDirections(job: Job, dir: string): boolean {
  return (
    (job.designKind === 'new' || job.designKind === 'redesign') &&
    job.config.design.directions === true &&
    !job.direction &&
    job.taskIndex === 0 &&
    Object.keys(job.taskApprovals).length === 0 &&
    !fs.existsSync(path.join(dir, 'design', 'T1', 'notes.md'))
  );
}

async function handleDirections(repoRoot: string, job: Job, tasks: PlanTask[], deps: EngineDeps, log: (line: string) => void): Promise<void> {
  const dir = jobDir(repoRoot, job.id);
  if (recoverStopped(dir, DIRECTIONS)) log(`[${job.id}] ds-factory was stopped while the directions were made; the designer goes on from there`);
  if (!readProgress(dir, DIRECTIONS)) clearProgress(dir, DIRECTIONS);
  const res = await runSingleWithValidation<Direction[]>(
    repoRoot,
    job,
    {
      role: 'designer',
      allowed: designerScope(repoRoot, dir, job, DIRECTIONS, true),
      task: directionsTask(tasks[0], usesDsDesigner(job)),
      tasks,
      outputHint: path.join(dir, 'design', DIRECTIONS, 'notes.md'),
    },
    deps,
    async () => {
      if (usesDsDesigner(job)) await checkDirectionPages(dir, tasks);
      const directions = parseDirections(checkDesignFiles(dir, DIRECTIONS));
      const shown = new Set(fs.readdirSync(path.join(dir, 'design', DIRECTIONS, 'previews')).map((f) => path.parse(f).name));
      const unseen = DIRECTION_IDS.filter((id) => !shown.has(id));
      if (unseen.length > 0) throw new Error(`The pictures of the three directions must be named A.png, B.png and C.png. Missing: ${unseen.join(', ')}`);
      return directions;
    },
    log,
  );
  if (!res.ok || !res.value) return escalateRun(repoRoot, job, res, 'design');
  clearProgress(dir, DIRECTIONS);
  transition(repoRoot, job, 'direction-review');
  ghComment(
    repoRoot,
    job,
    ['ds-factory made three design directions. A human picks one before the design is finished.', '', ...res.value.map((d) => `- **${d.id}: ${d.name}** ${d.idea}`), '', `Pick locally: \`ds-factory approve ${job.id} --pick A\` (or B, C)`].join('\n'),
  );
}

const critiqueRel = (taskId: string, round: number): string => `design/${taskId}/critique-${round}.md`;

/** A second pair of eyes before the person. */
async function runCritic(repoRoot: string, job: Job, task: PlanTask, tasks: PlanTask[], rel: string, deps: EngineDeps, log: (line: string) => void): Promise<SingleResult<'PASS' | 'CHANGES'>> {
  const file = path.join(jobDir(repoRoot, job.id), rel);
  return runSingleWithValidation(
    repoRoot,
    job,
    { role: 'reviewer-design', allowed: [rel], task, tasks, outputHint: file, ...(job.critic?.hints ? { hints: job.critic.hints } : {}) },
    deps,
    () => {
      const md = fs.readFileSync(file, 'utf8');
      if (!hasSummary(md)) throw new Error(`${path.basename(file)} must contain a "## Summary" heading`);
      return parseVerdict(md);
    },
    log,
  );
}

async function handleDesign(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  if (stopWithoutDsDesigner(repoRoot, job) || stopWithoutPictures(repoRoot, job, deps)) return;
  const dir = jobDir(repoRoot, job.id);
  let tasks: PlanTask[];
  try {
    tasks = planTasksOf(dir, job);
  } catch (err) {
    return escalate(repoRoot, job, 'plan-invalid', { error: (err as Error).message });
  }
  const task = tasks[job.taskIndex];
  if (!task) {
    return escalate(repoRoot, job, 'plan-invalid', { error: `taskIndex ${job.taskIndex} is outside the plan (${tasks.length} tasks)` });
  }
  if (needsDirections(job, dir)) return handleDirections(repoRoot, job, tasks, deps, log);
  const taskDir = path.join(dir, 'design', task.id);
  const maxRounds = job.config.design.critic_rounds ?? CRITIC_ROUNDS;
  const spent: Spent = { tokens: 0, conversations: 0 };
  if (job.critic?.task !== task.id) {
    job.critic = { task: task.id, sent: 0, next: 'designer' };
    // Remarks about an earlier version of this design.
    if (fs.existsSync(taskDir)) for (const f of fs.readdirSync(taskDir)) if (/^critique-\d+\.md$/.test(f)) fs.rmSync(path.join(taskDir, f));
  }
  const critic = job.critic;
  while (critic.next !== 'human') {
    if (critic.next === 'designer') {
      const res = await runDesigner(repoRoot, job, task, tasks, deps, log, spent);
      if (!res.ok) return escalateRun(repoRoot, job, res, 'design');
      if (res.value?.hints.length) critic.hints = res.value.hints;
      else delete critic.hints;
      job.missingPhotos = { ...job.missingPhotos, [task.id]: res.value?.missing ?? [] };
      if (usesDsDesigner(job) && lookOf(dir).effect) critic.movement = await lookAtMovement(job, dir, task, deps, log);
      critic.next = critic.sent < maxRounds ? 'critic' : 'human';
    } else {
      log(`[${job.id}] the critic looks at ${task.id}`);
      const rel = critiqueRel(task.id, critic.sent + 1);
      const res = await runCritic(repoRoot, job, task, tasks, rel, deps, log);
      // The design is finished, so a critic that fails must not hold it up. Files that changed are another matter.
      if (res.violation) return escalateRun(repoRoot, job, res, 'design');
      if (!res.ok) {
        critic.problem = (res.error ?? 'unknown').split('\n')[0].slice(0, 300);
        fs.rmSync(path.join(dir, rel), { force: true });
        log(`[${job.id}] the critic could not check ${task.id}: ${critic.problem}`);
      } else if (res.value === 'CHANGES') {
        critic.sent += 1;
        log(`[${job.id}] the critic sent ${task.id} back (${critic.sent} of at most ${maxRounds})`);
      } else critic.passed = true;
      // Above the limit there is no correction, but a finished design that the person can judge.
      const affordable = spent.tokens < (job.config.design.max_tokens ?? MAX_TASK_TOKENS);
      critic.next = res.ok && res.value === 'CHANGES' && affordable ? 'designer' : 'human';
      if (res.value === 'CHANGES') critic.open = !affordable;
    }
    saveJob(repoRoot, job);
  }
  transition(repoRoot, job, 'design-review');
  ghComment(
    repoRoot,
    job,
    [
      `ds-factory design task **${task.id} — ${task.title}** is ready for human approval.`,
      '',
      `Notes: \`.ds-factory/jobs/${job.id}/design/${task.id}/notes.md\`; previews in \`.ds-factory/jobs/${job.id}/design/${task.id}/previews/\`.`,
      '',
      `Approve locally: \`ds-factory approve ${job.id}\` or request changes: \`ds-factory request-changes ${job.id} -m "..."\``,
    ].join('\n'),
  );
}

/** The pictures of a design show everything standing still, so a remark about a movement needs pictures of its own. */
async function lookAtMovement(job: Job, dir: string, task: PlanTask, deps: EngineDeps, log: (line: string) => void): Promise<CriticState['movement']> {
  try {
    const files = await (deps.takeMoments ?? takeMoments)(dir, task, movementDir(dir, task.id));
    return files.length > 0 ? 'pictures' : 'still';
  } catch (err) {
    log(`[${job.id}] no pictures of the movement in ${task.id}: ${(err as Error).message.split('\n')[0]}`);
    return 'unseen';
  }
}

/** Without a browser for it nobody is held up, because the gate looks at the finished app again. */
async function refuseTooWide(job: Job, dir: string, task: PlanTask, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  let wide: string[] = [];
  try {
    wide = await (deps.checkNarrow ?? narrowProblems)(dir, task);
  } catch (err) {
    log(`[${job.id}] ${task.id} was not checked on a small phone: ${(err as Error).message.split('\n')[0]}`);
  }
  if (wide.length > 0) throw new PageProblems(`The pages do not fit a small phone:\n${wide.map((w) => `- ${w}`).join('\n')}`);
}

/** One version of a design task: the first one, or the corrections that the critic asked for. Returns the hints for the critic. */
async function runDesigner(repoRoot: string, job: Job, task: PlanTask, tasks: PlanTask[], deps: EngineDeps, log: (line: string) => void, spent: Spent): Promise<SingleResult<TaskPages>> {
  const dir = jobDir(repoRoot, job.id);
  const taskDir = path.join(dir, 'design', task.id);
  const critique = job.critic?.sent ? path.join(dir, critiqueRel(task.id, job.critic.sent)) : '';
  if (recoverStopped(dir, task.id)) log(`[${job.id}] ds-factory was stopped during ${task.id}; the designer goes on from there`);
  // Without a note this is a new design or a revision, where older pictures would be wrong.
  if (!readProgress(dir, task.id)) clearProgress(dir, task.id);
  const res = await runSingleWithValidation<TaskPages>(
    repoRoot,
    job,
    {
      role: 'designer',
      allowed: designerScope(repoRoot, dir, job, task.id, !job.direction && job.taskIndex === 0),
      task,
      tasks,
      outputHint: path.join(taskDir, 'notes.md'),
      ...(critique && fs.existsSync(critique)
        ? {
            critique: fs.readFileSync(critique, 'utf8').trim(),
            again: `The critic sent design ${task.id} back (${job.critic!.sent} of at most ${job.config.design.critic_rounds ?? CRITIC_ROUNDS}): ${firstFinding(critique) || 'see its remarks.'} All remarks: ${path.relative(repoRoot, critique).replaceAll('\\', '/')}`,
          }
        : {}),
    },
    deps,
    async () => {
      const found = usesDsDesigner(job) ? await checkTaskPages(dir, task) : { hints: [], missing: [] };
      checkDesignFiles(dir, task.id);
      if (usesDsDesigner(job)) await refuseTooWide(job, dir, task, deps, log);
      return found;
    },
    log,
    spent,
  );
  if (res.ok) clearProgress(dir, task.id);
  return res;
}

async function handleSpec(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  const dir = jobDir(repoRoot, job.id);
  const approvals = verifyDesignApprovals(dir, job);
  if (!approvals.ok) {
    return escalate(repoRoot, job, 'approval-invalid', { error: `Approval hashes are invalid: ${approvals.errors.join('; ')}` });
  }
  const expected = approvedHashLine(job);
  const res = await runSingleWithValidation<true>(
    repoRoot,
    job,
    { role: 'spec-writer', allowed: ['spec.md'], tasks: approvals.tasks, outputHint: path.join(dir, 'spec.md') },
    deps,
    () => {
      const md = fs.readFileSync(path.join(dir, 'spec.md'), 'utf8');
      if (!hasSummary(md)) throw new Error('spec.md must contain a "## Summary" heading');
      if (!md.includes(expected)) throw new Error(`spec.md must contain the exact line "${expected}"`);
      return true;
    },
    log,
  );
  if (!res.ok) return escalateRun(repoRoot, job, res, 'spec');
  job.round = 1;
  transition(repoRoot, job, 'build');
}

async function handleBuild(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  const dir = jobDir(repoRoot, job.id);
  const approvals = verifyDesignApprovals(dir, job);
  if (!approvals.ok) {
    return escalate(repoRoot, job, 'approval-invalid', { error: `Approval hashes are invalid: ${approvals.errors.join('; ')}` });
  }
  if (await stopWithoutTools(repoRoot, job, deps)) return;
  const res = await runSingleWithValidation<true>(
    repoRoot,
    job,
    {
      role: 'builder',
      allowed: ['build.md'],
      tasks: approvals.tasks,
      outputHint: path.join(dir, 'build.md'),
      ...(job.round > 1 && job.sentBack ? { again: `Round ${job.round} of ${job.config.max_rounds}. ${job.sentBack}` } : {}),
      ...(job.builderSessionId ? { sessionId: job.builderSessionId } : {}),
    },
    deps,
    () => {
      const md = fs.readFileSync(path.join(dir, 'build.md'), 'utf8');
      if (!hasSummary(md)) throw new Error('build.md must contain a "## Summary" heading');
      return true;
    },
    log,
  );
  if (!res.ok) return escalateRun(repoRoot, job, res, 'build');
  transition(repoRoot, job, 'gate');
}

async function handleGate(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  if (job.deliveryMode === 'github') {
    const draft = ensureDraftPr(repoRoot, job);
    saveJob(repoRoot, job);
    if (!draft.ok) {
      return escalate(repoRoot, job, draft.reason ?? 'github-pr-failed', {
        error: draft.error ?? 'Could not create draft PR',
        resumeStage: 'gate',
      });
    }
  }
  const dir = jobDir(repoRoot, job.id);
  const report = await runGate({ repoRoot, job, jobDir: dir, deps: gateDepsOf(deps) });
  log(`[${job.id}] gate round ${job.round}: ${report.ok ? 'PASS' : `FAIL (${report.reasons.length} problem(s)): ${brief(report.reasons.join('; '))}`}`);
  if (report.approvalInvalid) {
    return escalate(repoRoot, job, 'approval-invalid', { error: report.reasons.join('; ') });
  }
  if (report.ok) {
    job.gatedSha = report.evidence.headSha;
    delete job.syncedSha;
    transition(repoRoot, job, 'review');
    return;
  }
  // Everything else passed, and no builder can install a browser.
  if (report.reasons.every((r) => r.startsWith('browser-unavailable:'))) {
    return escalate(repoRoot, job, 'browser-unavailable', { error: report.reasons.join('; '), resumeStage: 'gate' });
  }
  // Another round would end the same way. A retry repeats only the check.
  if (report.reasons.every((r) => r.startsWith(CANNOT_RUN))) {
    return escalate(repoRoot, job, 'check-cannot-run', {
      error: `${report.reasons.map((r) => r.slice(CANNOT_RUN.length)).join('; ')}\nThis comes from this computer and not from the code, so no builder can correct it. Remove the cause, then try again: only the check is repeated.`,
      resumeStage: 'gate',
    });
  }
  const maxRounds = job.config.max_rounds;
  if (job.round >= maxRounds) {
    return escalate(repoRoot, job, 'max-rounds', {
      error: `Gate failed in the final round (${job.round}/${maxRounds}): ${report.reasons.slice(0, 5).join('; ')}`,
    });
  }
  job.sentBack = `The automatic check failed: ${brief(report.reasons.join('; '))}. Details: ${path.relative(repoRoot, report.reportPath).replaceAll('\\', '/')}`;
  job.round += 1;
  transition(repoRoot, job, 'build');
}

interface ReviewerDef {
  key: 'code' | 'design';
  role: 'reviewer-code' | 'reviewer-design';
  rel: string;
}

/** The newest finished review of this kind in an earlier round, when the job branch still contains the reviewed commit. */
function lastReview(repoRoot: string, job: Job, dir: string, key: ReviewerDef['key']): { head: string; file: string } | undefined {
  for (let round = job.round - 1; round >= 1; round--) {
    const rel = `round-${round}/review-${key}.md`;
    const entry = job.reviews?.[rel];
    const file = path.join(dir, rel);
    if (!entry || !fs.existsSync(file) || sha256File(file) !== entry.hash) continue;
    return isAncestor(worktreeAbs(repoRoot, job), entry.head, 'HEAD') ? { head: entry.head, file } : undefined;
  }
  return undefined;
}

function hasShots(dir: string, round: number): boolean {
  const shots = path.join(dir, `round-${round}`, 'shots');
  return fs.existsSync(shots) && fs.readdirSync(shots).length > 0;
}

/** Reviews and approval are about the gated commit. If the branch moved since, gate it again first. */
function backToGateIfMoved(repoRoot: string, job: Job, log: (line: string) => void): boolean {
  const head = headSha(worktreeAbs(repoRoot, job));
  if (head === job.gatedSha) return false;
  log(`[${job.id}] job branch is at ${head.slice(0, 12)}, which has not passed the gate; gating again`);
  transition(repoRoot, job, 'gate');
  return true;
}

async function handleReview(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  if (backToGateIfMoved(repoRoot, job, log)) return;
  const dir = jobDir(repoRoot, job.id);
  const round = job.round;
  const tasks = planTasksOf(dir, job);
  const reviewers: ReviewerDef[] = [{ key: 'code', role: 'reviewer-code', rel: `round-${round}/review-code.md` }];
  // A design job always has a human-approved design to compare with. A develop job can only be checked for
  // unwanted visual changes, which needs the screenshots of the gate. Neither depends on what intake reported.
  if (jobType(job) === 'design' || hasShots(dir, round)) {
    reviewers.push({ key: 'design', role: 'reviewer-design', rel: `round-${round}/review-design.md` });
  }

  const readVerdict = (rel: string): 'PASS' | 'CHANGES' | undefined => {
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) return undefined;
    try {
      const md = fs.readFileSync(file, 'utf8');
      if (!hasSummary(md)) return undefined;
      return parseVerdict(md);
    } catch {
      return undefined;
    }
  };

  // Keep a finished review only if a reviewer run wrote exactly this file for exactly this commit.
  const recorded = (rel: string): boolean => {
    const entry = job.reviews?.[rel];
    const file = path.join(dir, rel);
    return entry !== undefined && entry.head === job.gatedSha && fs.existsSync(file) && sha256File(file) === entry.hash;
  };
  let pending = reviewers.filter((r) => !recorded(r.rel) || readVerdict(r.rel) === undefined);
  const failures: Record<string, string> = {};
  let refused: string | undefined;
  const sessions: Record<string, string | undefined> = {}; // of reviews that only have to be corrected

  for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
    if (attempt > 0) log(`[${job.id}] retrying ${pending.map((r) => r.role).join(', ')}`);
    const specs: RoleSpec[] = pending.map((r) => ({
      role: r.role,
      allowed: [r.rel],
      tasks,
      round,
      outputHint: path.join(dir, r.rel),
      previousReview: lastReview(repoRoot, job, dir, r.key),
      ...(sessions[r.key] ? { sessionId: sessions[r.key], fix: true, refused: failures[r.key] } : refused ? { refused } : {}),
    }));
    if (attempt > 0) for (const [i, spec] of specs.entries()) spec.again = `The last work of the ${spec.role} was not accepted: ${brief(refused ?? failures[pending[i].key])}`;
    for (const spec of specs) log(`[${job.id}] ${modelLine(job, spec.role)}`);
    const batch = await runAgentSpecs(repoRoot, job, specs, deps);
    for (const note of batch.notes) log(`[${job.id}] ${note}`);
    const record = (def: ReviewerDef): void => {
      job.reviews = { ...job.reviews, [def.rel]: { hash: sha256File(path.join(dir, def.rel)), head: job.gatedSha! } };
    };
    if (batch.violation) {
      if (!batch.restored || attempt > 0) {
        if (batch.onlyOutside) for (const [i, def] of pending.entries()) if (batch.outcomes[i]?.ok && readVerdict(def.rel)) record(def);
        const error = batch.onlyOutside ? `${batch.violation} If these are your own edits, run retry: finished reviews are kept.` : batch.violation;
        return escalate(repoRoot, job, 'agent-violation', { error, resumeStage: 'review' });
      }
      // The reviewers share the worktree, so nobody knows which one changed it. Repeat them all.
      refused = batch.violation;
      continue;
    }
    const stillPending: ReviewerDef[] = [];
    for (let i = 0; i < pending.length; i++) {
      const def = pending[i];
      const outcome = batch.outcomes[i];
      const verdict = readVerdict(def.rel);
      if (outcome?.ok && verdict) {
        delete failures[def.key];
        record(def);
        continue;
      }
      failures[def.key] = !outcome?.ok
        ? outcome?.error ?? `${def.role} failed`
        : `${def.rel} is invalid (needs "## Summary" and one "VERDICT: PASS|CHANGES" line)`;
      sessions[def.key] = outcome?.ok ? outcome.sessionId : undefined;
      stillPending.push(def);
    }
    pending = stillPending;
    if (batch.outcomes.some((o) => o.final)) break;
  }

  if (pending.length > 0) {
    return escalate(repoRoot, job, 'agent-error', {
      error: pending.map((r) => `${r.role}: ${failures[r.key] ?? 'failed'}`).join('\n'),
      resumeStage: 'review',
    });
  }

  const verdicts = reviewers.map((r) => ({ ...r, verdict: readVerdict(r.rel)! }));
  const changed = verdicts.filter((v) => v.verdict === 'CHANGES');
  log(`[${job.id}] review round ${round}: ${verdicts.map((v) => `${v.role}=${v.verdict}`).join(', ')}`);
  if (changed.length === 0) {
    transition(repoRoot, job, 'approve');
    return;
  }
  const maxRounds = job.config.max_rounds;
  if (round >= maxRounds) {
    return escalate(repoRoot, job, 'max-rounds', {
      error: `Review requested changes in the final round (${round}/${maxRounds}): ${changed.map((v) => `${v.role} in ${v.rel}`).join(', ')}`,
    });
  }
  job.sentBack = changed
    .map((v) => `The ${v.role} asked for changes: ${firstFinding(path.join(dir, v.rel)) || 'see its review.'} Details: .ds-factory/jobs/${job.id}/${v.rel}`)
    .join(' ');
  job.round = round + 1;
  transition(repoRoot, job, 'build');
}

async function handleApprove(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  if (backToGateIfMoved(repoRoot, job, log)) return;
  const dir = jobDir(repoRoot, job.id);
  const res = await runSingleWithValidation<{ decision: 'APPROVE' | 'ESCALATE'; question?: string }>(
    repoRoot,
    job,
    { role: 'approver', allowed: ['decision.md'], tasks: planTasksOf(dir, job), outputHint: path.join(dir, 'decision.md') },
    deps,
    () => {
      const md = fs.readFileSync(path.join(dir, 'decision.md'), 'utf8');
      if (!hasSummary(md)) throw new Error('decision.md must contain a "## Summary" heading');
      return parseDecision(md);
    },
    log,
  );
  if (!res.ok || !res.value) {
    return escalateRun(repoRoot, job, res, 'approve');
  }
  if (res.value.decision === 'APPROVE') {
    // The person approved a design, and has not seen yet what became of it.
    const look = jobType(job) === 'design' && job.config.design.final_look !== false;
    const start = look && job.config.project.stack === 'flutter' ? await phoneStart(deps.readiness, worktreeAbs(repoRoot, job)) : undefined;
    if (start) job.phoneStart = start;
    else delete job.phoneStart;
    transition(repoRoot, job, look ? 'final-review' : 'delivering');
    if (look) ghComment(repoRoot, job, `ds-factory: the finished work passed all checks. A human looks at it once more before it is delivered.\n\nApprove locally: \`ds-factory approve ${job.id}\` or request changes: \`ds-factory request-changes ${job.id} -m "..."\``);
    return;
  }
  escalate(repoRoot, job, 'approver-escalated', {
    question: res.value.question ?? 'The approver escalated this job. Review the evidence and provide feedback or redesign.',
  });
}

async function handleDelivering(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  const result = await deliverJob(repoRoot, job, { gateDeps: gateDepsOf(deps) });
  if (result.ok) {
    if (usesDsDesigner(job)) {
      try {
        job.keptDesign = keepDesign(repoRoot, job.id, jobDir(repoRoot, job.id));
      } catch (err) {
        log(`[${job.id}] the approved design could not be copied to docs/designs: ${(err as Error).message}`);
      }
    }
    transition(repoRoot, job, 'done');
    ghComment(
      repoRoot,
      job,
      job.prNumber
        ? `ds-factory job \`${job.id}\` delivered and merged via PR #${job.prNumber}.`
        : `ds-factory job \`${job.id}\` delivered and merged locally.`,
    );
    return;
  }
  if (result.reason === 'approval-invalid') {
    escalate(repoRoot, job, 'approval-invalid', { error: result.error });
    return;
  }
  escalate(repoRoot, job, result.reason ?? 'delivery-failed', {
    error: result.error,
    resumeStage: result.resumeStage ?? 'delivering',
  });
}

async function runStage(repoRoot: string, job: Job, deps: EngineDeps, log: (line: string) => void): Promise<void> {
  // Intake creates the worktree; delivery removes it. Every stage in between needs a real one.
  if (job.stage !== 'intake' && job.stage !== 'delivering') {
    try {
      ensureWorktree({ repoRoot, worktreeRel: job.worktree, branch: job.branch, baseSha: job.baseSha });
    } catch (err) {
      return escalate(repoRoot, job, 'worktree-create-failed', { error: (err as Error).message, resumeStage: job.stage });
    }
  }
  switch (job.stage) {
    case 'intake':
      return handleIntake(repoRoot, job, deps, log);
    case 'plan':
      return handlePlan(repoRoot, job, deps, log);
    case 'design':
      return handleDesign(repoRoot, job, deps, log);
    case 'spec':
      return handleSpec(repoRoot, job, deps, log);
    case 'build':
      return handleBuild(repoRoot, job, deps, log);
    case 'gate':
      return handleGate(repoRoot, job, deps, log);
    case 'review':
      return handleReview(repoRoot, job, deps, log);
    case 'approve':
      return handleApprove(repoRoot, job, deps, log);
    case 'delivering':
      return handleDelivering(repoRoot, job, deps, log);
    default:
      return;
  }
}

/** In chat mode the next step happens in another chat, so it must be able to find out where the job stands. */
function handoffAfterStage(repoRoot: string, job: Job): void {
  if (job.stage === 'needs-human') return; // escalate() wrote one that says why
  if (!ROLES.some((role) => resolveRole(job.config, role).mode === 'session')) return;
  try {
    writeHandoff(repoRoot, job.id);
  } catch {
    /* best effort */
  }
}

/** Advance one job stage by stage until it waits for a human or finishes. */
async function advanceJob(repoRoot: string, jobId: string, deps: EngineDeps = {}, log: (line: string) => void = () => {}): Promise<Job> {
  const dir = jobDir(repoRoot, jobId);
  return withJobLockAsync(
    dir,
    async () => {
      let job = loadJob(repoRoot, jobId);
      let guard = 0;
      while (RUNNABLE_STAGES.includes(job.stage)) {
        if (++guard > 60) throw new Error(`Job ${job.id} did not settle (still ${job.stage})`);
        const key = `${job.stage}:${job.round}:${job.taskIndex}`;
        log(`[${job.id}] ${job.stage}${job.stage === 'design' ? ` T${job.taskIndex + 1}` : ''} (round ${job.round})`);
        await runStage(repoRoot, job, deps, log);
        job = loadJob(repoRoot, jobId);
        handoffAfterStage(repoRoot, job);
        if (WAITING_STAGES.includes(job.stage) || TERMINAL_STAGES.includes(job.stage)) break;
        if (`${job.stage}:${job.round}:${job.taskIndex}` === key) {
          throw new Error(`No state change while handling ${job.stage} for ${job.id}`);
        }
      }
      return job;
    },
    60_000,
  );
}

interface RunEntry {
  jobId: string;
  title: string;
  stage: Stage;
  round: number;
  reason?: string;
  resumeStage?: Stage;
}

interface RunFactoryOptions {
  jobQuery?: string;
  deps?: EngineDeps;
  log?: (line: string) => void;
  discover?: boolean;
}

interface RunFactoryResult {
  repoRoot: string;
  processed: RunEntry[];
  messages: string[];
}

function nextNumberedFile(dir: string, prefix: string, ext = '.md'): string {
  let max = 0;
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir)) {
      const m = entry.match(new RegExp(`^${prefix}-(\\d+)\\${ext}$`));
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return path.join(dir, `${prefix}-${max + 1}${ext}`);
}

/** Advance runnable jobs. Waiting jobs do not block runnable ones. */
export async function runFactory(cwd: string, opts: RunFactoryOptions = {}): Promise<RunFactoryResult> {
  if (!isGitRepo(cwd)) throw new Error('Not inside a git repository. Run "ds-factory init" in your project first.');
  const repoRoot = repoRootOf(cwd);
  const config = loadConfig(repoRoot);
  const deps = opts.deps ?? {};
  const log = opts.log ?? (() => {});
  const messages: string[] = [];
  const processed: RunEntry[] = [];

  const lock = acquireRunLock(repoRoot);
  try {
    // 1. Discover GitHub issues when configured and no single job was requested.
    if (opts.discover !== false && !opts.jobQuery && config.delivery !== 'local') {
      if (githubReady(repoRoot)) {
        const discovery = discoverGithubJobs(repoRoot, config);
        for (const err of discovery.errors) messages.push(`GitHub discovery: ${err}`);
        for (const job of discovery.created) messages.push(`Discovered issue #${job.issue} as job ${job.id}`);
      } else if (config.delivery === 'github') {
        messages.push(`GitHub discovery skipped: delivery is github but it still needs ${githubProblems(repoRoot).join('; ')}.`);
      }
    }

    // 2. Poll trusted replies for GitHub jobs waiting in needs-info.
    for (const candidate of listJobs(repoRoot)) {
      if (candidate.stage !== 'needs-info' || candidate.source !== 'github' || !candidate.issue || !candidate.questionMarker) continue;
      const reply = pollNeedsInfo(repoRoot, candidate);
      if (!reply) continue;
      await withJobLockAsync(jobDir(repoRoot, candidate.id), async () => {
        const job = loadJob(repoRoot, candidate.id);
        if (job.stage !== 'needs-info') return;
        const dir = jobDir(repoRoot, job.id);
        const file = nextNumberedFile(dir, 'reply');
        writeFileAtomic(file, `## Summary\n- Reply to ds-factory questions on GitHub from ${reply.author}\n\n${reply.body}\n`);
        const prev = job.stage;
        delete job.question;
        delete job.questionAt;
        delete job.questionMarker;
        job.stage = 'intake';
        saveJob(repoRoot, job);
        syncGithubLabels(repoRoot, job, prev);
        messages.push(`Job ${job.id}: trusted reply from ${reply.author} on issue #${job.issue} (${path.basename(file)})`);
      });
    }

    // 3. Advance runnable jobs in order.
    let queue: string[];
    if (opts.jobQuery) {
      const target = resolveJob(repoRoot, opts.jobQuery);
      queue = [target.id];
      if (!RUNNABLE_STAGES.includes(target.stage)) {
        messages.push(`Job ${target.id} is waiting at "${target.stage}"; nothing to run.`);
      }
    } else {
      queue = listJobs(repoRoot).map((j) => j.id);
    }

    for (const id of queue) {
      const before = loadJob(repoRoot, id);
      if (!RUNNABLE_STAGES.includes(before.stage)) continue;
      const after = await advanceJob(repoRoot, id, deps, log);
      processed.push({
        jobId: after.id,
        title: after.title,
        stage: after.stage,
        round: after.round,
        ...(after.reason ? { reason: after.reason } : {}),
        ...(after.resumeStage ? { resumeStage: after.resumeStage } : {}),
      });
    }
    return { repoRoot, processed, messages };
  } finally {
    lock.release();
  }
}
