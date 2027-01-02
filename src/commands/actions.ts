import fs from 'node:fs';
import path from 'node:path';
import { RUNNABLE_STAGES, type DecidedIn, type Job, type JobType, type PlanTask, type Stage } from '../core/types.js';
import { jobDir, jobType, loadJob, resolveJob, saveJob } from '../core/jobs.js';
import { ensureDir, writeFileAtomic, writeJsonAtomic } from '../core/fs.js';
import { removeWorktree, repoRootOf } from '../core/git.js';
import { isPidAlive, runPidOf, withJobLockAsync } from '../core/lock.js';
import { onlyDashboardApproves } from '../core/config.js';
import { clearOpenRoles } from '../core/openRoles.js';
import { killPid } from '../adapters/process.js';
import { currentChat } from '../adapters/leadChat.js';
import { writeHandoff } from './handoff.js';
import { DIRECTION_IDS, parseDirections, parsePlan, validateDesignNotes, validateTaskOutput } from '../core/contracts.js';
import { artworkOf, saveArtwork } from '../core/artwork.js';
import { DIRECTIONS } from '../core/directions.js';
import { usesDsDesigner } from '../core/dsDesigner.js';
import { computeDesignHash, hashTaskDir, sha256File } from '../core/hash.js';
import { verifyPlanApproval } from '../core/approvals.js';
import { syncGithubLabels } from '../core/engine.js';
import {
  githubReady,
  postIssueComment,
  runGh,
  setIssueLabel,
  LABEL_FACTORY,
  LABEL_NEEDS_DESIGN,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_INFO,
} from '../sources/github.js';

interface ActionResult {
  job: Job;
  message: string;
}

function rootOf(cwd: string): string {
  try {
    return repoRootOf(cwd);
  } catch {
    throw new Error('Not inside a git repository. Run "ds-factory init" first.');
  }
}

function requireStage(job: Job, allowed: Stage[], action: string): void {
  if (!allowed.includes(job.stage)) {
    throw new Error(`Cannot ${action}: job ${job.id} is at "${job.stage}", expected ${allowed.join(' or ')}.`);
  }
}

function nextNumbered(dir: string, prefix: string): { name: string; number: number } {
  let max = 0;
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir)) {
      const m = entry.match(new RegExp(`^${prefix}-(\\d+)\\.md$`));
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  const number = max + 1;
  return { name: `${prefix}-${number}.md`, number };
}

/** Move finished rounds out of the way and forget what they proved, so round 1 starts from nothing. */
function archiveRounds(dir: string, job: Job, archiveDir: string): void {
  for (const entry of fs.readdirSync(dir).filter((name) => /^round-\d+$/.test(name))) {
    ensureDir(archiveDir);
    fs.renameSync(path.join(dir, entry), path.join(archiveDir, entry));
  }
  job.round = 1;
  delete job.sentBack;
  delete job.reviews;
  delete job.gatedSha;
  delete job.syncedSha;
}

function finish(repoRoot: string, job: Job, prev: Stage, next: Stage): void {
  job.stage = next;
  delete job.error;
  delete job.reason;
  delete job.question;
  delete job.questionAt;
  delete job.questionMarker;
  delete job.resumeStage;
  saveJob(repoRoot, job);
  syncGithubLabels(repoRoot, job, prev);
}

/** For the chat that leads the job, which may hear of a decision only when it goes on. */
function remember(job: Job, did: string, via: DecidedIn | undefined, note = '', at = new Date().toISOString()): void {
  job.lastDecision = { did, via: via ?? (currentChat() ? 'chat' : 'terminal'), at, ...(note.trim() ? { note: note.trim() } : {}) };
}

function ghComment(repoRoot: string, job: Job, body: string): void {
  if (job.source === 'github' && job.issue !== undefined && job.deliveryMode === 'github' && githubReady(repoRoot)) {
    try {
      postIssueComment(repoRoot, job.issue, body);
    } catch {
      /* best effort */
    }
  }
}

function tasksOf(dir: string, job: Job): PlanTask[] {
  const file = path.join(dir, 'plan.md');
  if (!fs.existsSync(file)) throw new Error('plan.md is missing');
  return parsePlan(fs.readFileSync(file, 'utf8'), usesDsDesigner(job));
}

interface ApproveOptions {
  note?: string;
  approver?: string;
  /** Left out = found out from the surroundings of the command. */
  via?: DecidedIn;
  /** A, B or C at direction-review. */
  pick?: string;
  now?: () => Date;
}

/** Pictures of the plan that nobody added yet, as a sentence for the person. */
function missingPictures(repoRoot: string, job: Job, dir: string): string {
  const missing = artworkOf(repoRoot, dir).filter((a) => !a.path);
  if (missing.length === 0) return '';
  const without = usesDsDesigner(job) ? 'The design gets a placeholder for each.' : 'The designer generates them if it has an image tool, otherwise it leaves a placeholder.';
  return ` Still missing: ${missing.map((a) => a.name).join(', ')}. ${without} To add your own: ds-factory artwork ${job.id} ${missing[0].name} <file>`;
}

/** Approve the plan, the current design task or the finished work, or pick a direction. */
export async function approveJob(cwd: string, query: string, opts: ApproveOptions = {}): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, ['plan-review', 'direction-review', 'design-review', 'final-review'], 'approve');
    if (opts.pick !== undefined && job.stage !== 'direction-review') throw new Error(`Cannot pick a direction: job ${job.id} is at "${job.stage}".`);
    const approver = opts.approver ?? 'local-human';
    const time = (opts.now ?? (() => new Date()))().toISOString();
    const note = opts.note ?? '';
    const via = opts.via ?? (currentChat() ? 'chat' : 'terminal');
    if (via !== 'dashboard' && onlyDashboardApproves(repoRoot, job)) {
      throw new Error(`Cannot approve here: this project takes approvals only in the dashboard (approvals: dashboard in .ds-factory/config.yaml). The person opens it with "ds-factory dashboard".`);
    }
    const decided = (what: string, did = `approved ${what}`): void => {
      job.decisions = [...(job.decisions ?? []), { what, via, at: time }];
      remember(job, did, via, note, time);
    };

    if (job.stage === 'plan-review') {
      const planFile = path.join(dir, 'plan.md');
      if (!fs.existsSync(planFile)) throw new Error('plan.md is missing');
      const tasks = tasksOf(dir, job);
      const hash = sha256File(planFile);
      writeJsonAtomic(path.join(dir, 'plan-approval.json'), {
        kind: 'plan',
        hash,
        approver,
        via,
        time,
        ...(note ? { note } : {}),
      });
      job.planHash = hash;
      job.taskIndex = 0;
      job.taskApprovals = {};
      delete job.designHash;
      decided('the plan');
      const prev = job.stage;
      if (jobType(job) === 'develop') {
        finish(repoRoot, job, prev, 'spec');
        ghComment(repoRoot, job, `ds-factory plan approved locally (hash \`${hash.slice(0, 12)}\`, ${tasks.length} task(s)).`);
        return {
          job,
          message: `Approved plan for ${job.id} (${tasks.length} task(s), hash ${hash.slice(0, 12)}). Run "ds-factory run" to write the spec, build, gate, review and deliver.`,
        };
      }
      finish(repoRoot, job, prev, 'design');
      ghComment(repoRoot, job, `ds-factory plan approved locally (hash \`${hash.slice(0, 12)}\`, ${tasks.length} design task(s)).`);
      return {
        job,
        message: `Approved plan for ${job.id} (${tasks.length} task(s), hash ${hash.slice(0, 12)}). Next design task T1 is queued. Run "ds-factory run".${missingPictures(repoRoot, job, dir)}`,
      };
    }

    if (job.stage === 'direction-review') {
      const directions = parseDirections(fs.readFileSync(path.join(dir, 'design', DIRECTIONS, 'notes.md'), 'utf8'));
      const picked = directions.find((d) => d.id === opts.pick?.trim().toUpperCase());
      if (!picked) throw new Error(`Pick one direction: ds-factory approve ${job.id} --pick ${DIRECTION_IDS.join('|')}`);
      job.direction = { ...picked, ...(note ? { note } : {}) };
      delete job.critic;
      decided(`direction ${picked.id}`, `picked direction ${picked.id} (${picked.name})`);
      finish(repoRoot, job, job.stage, 'design');
      ghComment(repoRoot, job, `ds-factory direction ${picked.id} (${picked.name}) was picked locally. The designer finishes it now.`);
      return { job, message: `Picked direction ${picked.id} (${picked.name}) for ${job.id}. Run "ds-factory run" to finish the design.${missingPictures(repoRoot, job, dir)}` };
    }

    if (job.stage === 'final-review') {
      writeJsonAtomic(path.join(dir, 'final-approval.json'), { kind: 'final', commit: job.gatedSha, approver, via, time, ...(note ? { note } : {}) });
      decided('the finished work');
      finish(repoRoot, job, job.stage, 'delivering');
      ghComment(repoRoot, job, 'ds-factory: the finished work was approved locally and is delivered now.');
      return { job, message: `Approved the finished work of ${job.id}. Run "ds-factory run" to deliver it.` };
    }

    // design-review
    const planCheck = verifyPlanApproval(dir, job);
    if (!planCheck.ok) throw new Error(`Plan approval is invalid: ${planCheck.errors.join('; ')}`);
    const tasks = planCheck.tasks ?? [];
    const task = tasks[job.taskIndex];
    if (!task) throw new Error(`No design task at index ${job.taskIndex}`);
    const taskDir = path.join(dir, 'design', task.id);
    const output = validateTaskOutput(taskDir);
    if (!output.ok) throw new Error(`Design task ${task.id} output is invalid: ${output.errors.join('; ')}`);
    const notesFile = path.join(taskDir, 'notes.md');
    const notes = fs.readFileSync(notesFile, 'utf8');
    const notesCheck = validateDesignNotes(notes);
    if (!notesCheck.ok) throw new Error(`Design task ${task.id} notes are invalid: ${notesCheck.errors.join('; ')}`);

    const { hash } = hashTaskDir(taskDir);
    writeJsonAtomic(path.join(taskDir, 'approval.json'), {
      kind: 'task',
      task: task.id,
      hash,
      approver,
      via,
      time,
      ...(note ? { note } : {}),
    });
    job.taskApprovals[task.id] = hash;
    decided(`design ${task.id}`);

    const remaining = job.taskIndex + 1 < tasks.length;
    if (remaining) {
      job.taskIndex += 1;
      const prev = job.stage;
      finish(repoRoot, job, prev, 'design');
      const nextTask = tasks[job.taskIndex];
      ghComment(repoRoot, job, `ds-factory design task ${task.id} approved locally. Next: ${nextTask.id} — ${nextTask.title}.`);
      return {
        job,
        message: `Approved design task ${task.id} (${task.title}) for ${job.id}. Next design task ${nextTask.id} is queued. Run "ds-factory run".`,
      };
    }

    // Last task approval = design sign-off.
    const designHash = computeDesignHash(job.planHash!, job.taskApprovals);
    job.designHash = designHash;
    writeJsonAtomic(path.join(dir, 'design-approval.json'), {
      kind: 'design',
      hash: designHash,
      planHash: job.planHash,
      tasks: { ...job.taskApprovals },
      approver,
      via,
      time,
      ...(note ? { note } : {}),
    });
    const prev = job.stage;
    finish(repoRoot, job, prev, 'spec');
    ghComment(repoRoot, job, `ds-factory design sign-off complete locally (${tasks.length} task(s), design hash \`${designHash.slice(0, 12)}\`).`);
    return {
      job,
      message: `Approved design task ${task.id}. Design sign-off complete for ${job.id} (design hash ${designHash.slice(0, 12)}). Run "ds-factory run" to write the spec, build, gate, review and deliver.`,
    };
  });
}

function setType(job: Job, type: JobType): void {
  job.type = type;
  job.typeBy = 'you';
  delete job.typeReason;
}

/** Request changes on the plan, the current design task or the finished work. A new job type needs a new plan. */
export async function requestChanges(cwd: string, query: string, message: string, type?: JobType, via?: DecidedIn): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  if (!message.trim() && !type) throw new Error('A change request message is required (-m "...")');
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, type ? ['plan-review'] : ['plan-review', 'direction-review', 'design-review', 'final-review'], type ? 'change the type' : 'request changes');
    if (job.stage === 'plan-review') {
      const old = jobType(job);
      if (type === old && !message.trim()) throw new Error(`Job ${job.id} is already a ${type} job.`);
      const { name } = nextNumbered(dir, 'feedback');
      const change = type && type !== old ? `- Human changed the job type from ${old} to ${type}, so the plan must be written again for that type\n` : '';
      writeFileAtomic(path.join(dir, name), `## Summary\n- Human requested changes to the plan\n${change}\n${message.trim()}\n`);
      if (type) setType(job, type);
      remember(job, change ? `changed the type of the job to ${type}, so the plan is written again` : 'asked for changes to the plan', via, message);
      const prev = job.stage;
      delete job.planHash;
      finish(repoRoot, job, prev, 'plan');
      return { job, message: `Recorded ${name} for ${job.id}. Planner will revise the plan on the next "ds-factory run".` };
    }
    if (job.stage === 'direction-review') {
      const folder = path.join(dir, 'design', DIRECTIONS);
      const { name } = nextNumbered(folder, 'feedback');
      writeFileAtomic(path.join(folder, name), `## Summary\n- Human wants other directions\n\n${message.trim()}\n`);
      remember(job, 'asked for other directions', via, message);
      finish(repoRoot, job, job.stage, 'design');
      return { job, message: `Recorded ${name} for ${job.id}. The designer makes three new directions on the next "ds-factory run".` };
    }
    if (job.stage === 'final-review') remember(job, 'asked for changes to the finished work', via, message);
    if (job.stage === 'final-review') return backToBuild(repoRoot, job, dir, 'Human looked at the finished work and wants changes', message);
    const tasks = tasksOf(dir, job);
    const task = tasks[job.taskIndex];
    if (!task) throw new Error(`No design task at index ${job.taskIndex}`);
    const taskDir = path.join(dir, 'design', task.id);
    ensureDir(taskDir);
    const { name } = nextNumbered(taskDir, 'feedback');
    writeFileAtomic(path.join(taskDir, name), `## Summary\n- Human requested changes to design task ${task.id}\n\n${message.trim()}\n`);
    delete job.critic; // it checks the changed design again
    remember(job, `asked for changes to design ${task.id}`, via, message);
    const prev = job.stage;
    finish(repoRoot, job, prev, 'design');
    return {
      job,
      message: `Recorded ${name} for design task ${task.id} in ${job.id}. The designer will revise this task on the next "ds-factory run".`,
    };
  });
}

function backToBuild(repoRoot: string, job: Job, dir: string, why: string, message: string): ActionResult {
  const { name } = nextNumbered(dir, 'feedback');
  writeFileAtomic(path.join(dir, name), `## Summary\n- ${why} (fresh round budget)\n\n${message.trim()}\n`);
  job.feedbackCount += 1;
  delete job.keptWork;
  archiveRounds(dir, job, path.join(dir, 'archive', `feedback-${job.feedbackCount}`));
  finish(repoRoot, job, job.stage, 'build');
  ghComment(repoRoot, job, `ds-factory received human feedback; rebuilding from round 1.`);
  return {
    job,
    message: `Feedback saved as ${name}. Job ${job.id} returns to build with a fresh round budget (round 1). Run "ds-factory run".`,
  };
}

/** Human feedback on a needs-human job: back to build with a fresh round budget. */
export async function feedbackJob(cwd: string, query: string, message: string, via?: DecidedIn): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  if (!message.trim()) throw new Error('A feedback message is required (-m "...")');
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, ['needs-human'], 'send feedback');
    if (jobType(job) === 'develop' ? !job.planHash : !job.designHash) {
      throw new Error(
        `Cannot send feedback: the ${jobType(job) === 'develop' ? 'plan of ' + job.id + ' is not approved' : 'design of ' + job.id + ' is not signed off'}, so there is nothing to rebuild. Use "ds-factory ${job.resumeStage ? 'retry' : 'redesign'}" instead.`,
      );
    }
    remember(job, 'sent the job back to the builder', via, message);
    return backToBuild(repoRoot, job, dir, 'Human feedback on needs-human job', message);
  });
}

/** Give a picture that the plan asks for, or replace one. The design changes only when the designer works again. */
export async function addArtwork(cwd: string, query: string, name: string, data: Buffer): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, ['plan-review', 'design', 'direction-review', 'design-review', 'final-review', 'needs-human'], 'add a picture');
    const names = artworkOf(repoRoot, dir).map((a) => a.name);
    if (!names.includes(name)) throw new Error(`The plan of ${job.id} asks for no picture "${name}". It asks for: ${names.join(', ') || 'none'}`);
    saveArtwork(dir, name, data);
    job.ownArtwork = [...new Set([...(job.ownArtwork ?? []), name])];
    saveJob(repoRoot, job);
    const later = job.stage === 'direction-review' ? ' It is used when you pick a direction.' : job.stage === 'design-review' ? ' To see it in the design, request changes.' : job.stage === 'final-review' ? ' To put it into the app, request changes.' : '';
    return { job, message: `Picture "${name}" saved for ${job.id}.${later}` };
  });
}

/** Retry an agent/infra failure or resume delivery without spending a round. */
export async function retryJob(cwd: string, query: string, via?: DecidedIn): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, ['needs-human'], 'retry');
    if (!job.resumeStage) {
      throw new Error(
        `Job ${job.id} has no resumable stage (reason: ${job.reason ?? 'unknown'}). Use "ds-factory feedback ${job.id} -m \\"...\\"" or "ds-factory redesign ${job.id} -m \\"...\\"" instead.`,
      );
    }
    const stage = job.resumeStage;
    const prev = job.stage;
    remember(job, `said to try again, from "${stage}" on`, via);
    finish(repoRoot, job, prev, stage);
    ghComment(repoRoot, job, `ds-factory human retry requested; resuming at "${stage}" without spending a round.`);
    return { job, message: `Job ${job.id} resumes at "${stage}" without spending a round. Run "ds-factory run".` };
  });
}

/** Archive design, spec and plan; clear approvals and rounds; return to plan. */
export async function redesignJob(cwd: string, query: string, message: string, type?: JobType, via?: DecidedIn): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  if (!message.trim()) throw new Error('A redesign note is required (-m "...")');
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, ['needs-human'], 'redesign');
    const n = job.redesignCount + 1;
    const archiveDir = path.join(dir, 'archive', String(n));
    ensureDir(archiveDir);
    for (const entry of ['design', 'spec.md', 'plan.md', 'plan-approval.json', 'design-approval.json', 'build.md', 'decision.md']) {
      const src = path.join(dir, entry);
      if (fs.existsSync(src)) fs.renameSync(src, path.join(archiveDir, entry));
    }
    writeFileAtomic(
      path.join(dir, `redesign-${n}.md`),
      `## Summary\n- Human requested a redesign; previous design, spec and plan archived under archive/${n}/\n- All plan and task approvals cleared; rounds reset\n\n${message.trim()}\n`,
    );
    job.redesignCount = n;
    if (type) setType(job, type);
    delete job.planHash;
    delete job.designHash;
    delete job.direction;
    delete job.critic;
    delete job.missingPhotos;
    job.taskApprovals = {};
    job.taskIndex = 0;
    archiveRounds(dir, job, archiveDir);
    delete job.builderSessionId; // its context is the old design
    delete job.keptWork;
    remember(job, 'asked for a new plan and design', via, message);
    const prev = job.stage;
    finish(repoRoot, job, prev, 'plan');
    ghComment(repoRoot, job, `ds-factory human requested a redesign. Approvals were cleared and the job returns to planning.`);
    return {
      job,
      message: `Archived previous design, spec and plan under archive/${n}/. Approvals cleared; job ${job.id} returns to plan (fresh plan and all design approvals required). Run "ds-factory run".`,
    };
  });
}

/** Reject a waiting job: close PR, delete branch + worktree, keep the job folder. */
export async function rejectJob(cwd: string, query: string, message: string, via?: DecidedIn): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  if (!message.trim()) throw new Error('A rejection reason is required (-m "...")');
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, ['plan-review', 'direction-review', 'design-review', 'final-review', 'needs-info', 'needs-human'], 'reject');
    if (job.prNumber && job.deliveryMode === 'github') {
      runGh(['pr', 'close', String(job.prNumber), '--delete-branch'], repoRoot, { timeoutMs: 60_000 });
    }
    removeWorktree(repoRoot, job.worktree, job.branch);
    const prev = job.stage;
    job.stage = 'rejected';
    job.reason = message.trim();
    remember(job, 'dropped the job', via, message);
    delete job.question;
    delete job.questionAt;
    delete job.questionMarker;
    delete job.error;
    delete job.resumeStage;
    saveJob(repoRoot, job);
    syncGithubLabels(repoRoot, job, prev);
    if (job.source === 'github' && job.issue !== undefined) {
      setIssueLabel(repoRoot, job.issue, { remove: [LABEL_FACTORY, LABEL_NEEDS_INFO, LABEL_NEEDS_DESIGN, LABEL_NEEDS_HUMAN] });
    }
    ghComment(repoRoot, job, `ds-factory job rejected by operator: ${job.reason}`);
    return { job, message: `Job ${job.id} rejected. PR/branch/worktree cleaned up; job folder kept.` };
  });
}

/** End the run that works on this job now. What the agents saved stays, and a retry goes on from there. */
export async function stopJob(cwd: string, query: string, via?: DecidedIn): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  const pid = runPidOf(repoRoot, dir);
  if (pid === undefined || pid === process.pid) throw new Error(`Cannot stop: no run works on job ${target.id} now.`);
  if (loadJob(repoRoot, target.id).stage === 'delivering') throw new Error(`Cannot stop: job ${target.id} is being delivered. That takes only a moment.`);
  killPid(pid);
  for (let i = 0; i < 100 && isPidAlive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  if (isPidAlive(pid)) throw new Error(`Cannot stop job ${target.id}: its run (process ${pid}) does not end.`);
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    clearOpenRoles(path.join(dir, 'logs'));
    // It may have reached a decision of the person in the last moment.
    if (!RUNNABLE_STAGES.includes(job.stage)) return { job, message: `The run of ${job.id} has ended.` };
    const prev = job.stage;
    remember(job, 'stopped the job', via);
    finish(repoRoot, job, prev, 'needs-human');
    job.reason = 'stopped';
    job.resumeStage = prev;
    saveJob(repoRoot, job);
    writeHandoff(repoRoot, job.id, 'The person stopped this job.');
    return { job, message: `Stopped ${job.id}. To go on: ds-factory retry ${job.id}. To drop it: ds-factory reject ${job.id} -m "..."` };
  });
}

/** Answer a local needs-info question: back to intake, no round spent. */
export async function replyJob(cwd: string, query: string, message: string, via?: DecidedIn): Promise<ActionResult> {
  const repoRoot = rootOf(cwd);
  const target = resolveJob(repoRoot, query);
  const dir = jobDir(repoRoot, target.id);
  if (!message.trim()) throw new Error('A reply message is required (-m "...")');
  return withJobLockAsync(dir, async () => {
    const job = loadJob(repoRoot, target.id);
    requireStage(job, ['needs-info'], 'reply');
    const { name } = nextNumbered(dir, 'reply');
    writeFileAtomic(path.join(dir, name), `## Summary\n- Human reply to ds-factory questions\n\n${message.trim()}\n`);
    delete job.question;
    delete job.questionAt;
    delete job.questionMarker;
    remember(job, 'answered the questions', via, message);
    const prev = job.stage;
    finish(repoRoot, job, prev, 'intake');
    return { job, message: `Reply saved as ${name}. Job ${job.id} returns to intake. Run "ds-factory run".` };
  });
}
