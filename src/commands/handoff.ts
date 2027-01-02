import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, writeFileAtomic } from '../core/fs.js';
import { currentBranch, repoRootOf } from '../core/git.js';
import { jobDir, jobType, resolveJob } from '../core/jobs.js';
import { resolveRole } from '../core/config.js';
import { messagesOf } from '../core/messages.js';
import { leadMessage } from '../core/openRoles.js';
import { placeOf, stageHint } from '../core/stageHint.js';
import { TERMINAL_STAGES, type Job } from '../core/types.js';

const HANDOFF_REL = path.join('docs', 'handoff-current.md');

function fmtList(items: string[]): string {
  if (items.length === 0) return '- (none)';
  return items.map((i) => `- ${i}`).join('\n');
}

/** What the finished roles left behind, in the order it was written. */
function finishedFiles(repoRoot: string, job: Job): string[] {
  const dir = jobDir(repoRoot, job.id);
  const round = `round-${job.round}`;
  const files = ['intake.md', 'plan.md', 'design', 'spec.md', 'build.md', `${round}/gate.md`, `${round}/review-code.md`, `${round}/review-design.md`, 'decision.md'];
  return files.filter((rel) => fs.existsSync(path.join(dir, rel))).map((rel) => `.ds-factory/jobs/${job.id}/${rel}`);
}

const MAX_SAID = 12;
const MAX_SAID_CHARS = 500;

/** What the person decided and said, so that a new chat does not ask again. */
function saidByPerson(repoRoot: string, job: Job): string[] {
  const dir = jobDir(repoRoot, job.id);
  const short = (text: string): string => {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > MAX_SAID_CHARS ? `${line.slice(0, MAX_SAID_CHARS)} ... (shortened)` : line;
  };
  const approved = Object.keys(job.taskApprovals);
  const messages = fs.existsSync(dir) ? messagesOf(dir) : [];
  return [
    ...(job.planHash ? ['Approved the plan'] : []),
    ...(job.direction ? [`Picked direction ${job.direction.id} (${job.direction.name})${job.direction.note ? `: ${short(job.direction.note)}` : ''}`] : []),
    ...(approved.length ? [`Approved the design of ${approved.join(', ')}`] : []),
    ...messages.slice(0, MAX_SAID).reverse().map((m) => `${m.at.slice(0, 16).replace('T', ' ')}, ${m.about}: ${short(m.text)}`),
    ...(messages.length > MAX_SAID ? [`${messages.length - MAX_SAID} older messages are in the job folder`] : []),
  ];
}

/** One chat leads the job, and helpers of that chat do the work. */
function inChat(job: Job): boolean {
  const { mode, sessionCommand } = resolveRole(job.config, 'planner');
  return mode === 'session' && !sessionCommand && !TERMINAL_STAGES.includes(job.stage);
}

/** `nextSteps` replaces the usual next command, for example with the role that starts now. */
function renderHandoff(job: Job | undefined, repoRoot: string, note?: string, nextSteps?: string[]): string {
  const now = new Date().toISOString();
  const branch = (() => {
    try { return currentBranch(repoRoot); } catch { return '(unknown)'; }
  })();
  const next: string[] = [...(nextSteps ?? [])];
  if (next.length > 0) {
    /* given by the caller */
  } else if (job) {
    if (job.stage === 'plan-review') next.push(`Review plan: .ds-factory/jobs/${job.id}/plan.md`, `Then: npx ds-factory approve ${job.id} OR npx ds-factory request-changes ${job.id} -m "..."`);
    else if (job.stage === 'direction-review') next.push(`Compare the directions: .ds-factory/jobs/${job.id}/design/directions/`, `Then: npx ds-factory approve ${job.id} --pick A (or B, C) OR npx ds-factory request-changes ${job.id} -m "..."`);
    else if (job.stage === 'design-review') next.push(`Review design: .ds-factory/jobs/${job.id}/design/T${job.taskIndex + 1}/previews/`, `Then: npx ds-factory approve ${job.id} OR npx ds-factory request-changes ${job.id} -m "..."`);
    else if (job.stage === 'final-review') next.push(...stageHint(job));
    else if (job.stage === 'needs-info') next.push(`Reply: npx ds-factory reply ${job.id} -m "..."`);
    else if (job.stage === 'needs-human') next.push(`Inspect: npx ds-factory status ${job.id} --json`, `Then: npx ds-factory retry ${job.id} OR npx ds-factory feedback ${job.id} -m "..."`);
    else if (TERMINAL_STAGES.includes(job.stage)) next.push('Nothing. The job is finished.', ...stageHint(job));
    else if (!inChat(job)) next.push(`Continue: npx ds-factory run ${job.id}`);
    if (inChat(job)) next.push(`Go on in the chat that leads this job, or in a new chat: ${leadMessage(job.id)}`);
  } else {
    next.push('State the next command/action here.');
  }

  return [
    '# Handoff (current)',
    '',
    `- Timestamp: ${now}`,
    `- Repo: ${repoRoot}`,
    `- Branch: ${branch}`,
    `- Job: ${job ? `${job.id} (${job.title})` : '(none)'}`,
    `- Stage/status: ${job ? job.stage : '(n/a)'}`,
    `- Reason: ${job?.reason ?? '(none)'}`,
    `- Error: ${job?.error ?? '(none)'}`,
    '',
    '## Goal',
    job ? job.title : '(fill in)',
    '',
    '## Done',
    job
      ? fmtList([
          `Stage: ${job.stage}`,
          `Type: ${jobType(job)}`,
          `Round: ${job.round}/${job.config.max_rounds}`,
          `Worktree: ${placeOf(job).worktree || '(none)'}`,
        ])
      : '- (fill in)',
    '',
    '## Not done / blocked',
    note ? `- ${note}` : job ? `- ${job.question ?? job.reason ?? 'Nothing is blocked. See "Next".'}` : '- (fill in)',
    '',
    ...(job ? ['## What the person decided and said', fmtList(saidByPerson(repoRoot, job)), ''] : []),
    '## Next (copy/paste)',
    fmtList(next),
    '',
    '## Key files',
    fmtList(
      job
        ? [
            `.ds-factory/jobs/${job.id}/job.json`,
            ...finishedFiles(repoRoot, job),
            'docs/handoff-current.md',
          ]
        : ['docs/handoff-current.md'],
    ),
    '',
    '## Risks / decisions',
    '- Handoff overwrites this file each time. Trust repo/job state if conflict.',
    '',
  ].join('\n');
}

export function writeHandoff(cwd: string, jobRef?: string, note?: string, nextSteps?: string[]): { path: string; jobId?: string } {
  const repoRoot = repoRootOf(cwd);
  let job: Job | undefined;
  if (jobRef) {
    job = resolveJob(repoRoot, jobRef);
  }
  const outPath = path.join(repoRoot, HANDOFF_REL);
  ensureDir(path.dirname(outPath));
  writeFileAtomic(outPath, renderHandoff(job, repoRoot, note, nextSteps));
  return { path: outPath, jobId: job?.id };
}
