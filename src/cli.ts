#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageRoot } from './core/skills.js';
import { INIT_USAGE, INIT_VALUE_FLAGS, detectForDoctor, missingHere, runInit, type SetupDeps } from './commands/setup.js';
import { runDoctor } from './commands/doctor.js';
import { createJobFromBrief } from './commands/brief.js';
import { jobDir, jobType, listJobs, loadJob, resolveJob } from './core/jobs.js';
import { isGitRepo, repoRootOf } from './core/git.js';
import { parseJobType, parsePlan } from './core/contracts.js';
import { needsDirections, runFactory } from './core/engine.js';
import { JOBS_REL } from './core/config.js';
import {
  approveJob,
  feedbackJob,
  redesignJob,
  rejectJob,
  replyJob,
  addArtwork,
  requestChanges,
  retryJob,
  stopJob,
} from './commands/actions.js';
import { startDashboard } from './dashboard/server.js';
import { dashboardAddress } from './core/dashboardAddress.js';
import { writeHandoff } from './commands/handoff.js';
import { nextStep } from './commands/next.js';
import { addChatNote } from './core/messages.js';
import { placeOf, stageHint } from './core/stageHint.js';
import { artworkOf, lookOf } from './core/artwork.js';
import { iconTitle } from './core/icons.js';
import { criticText, DIRECTIONS, movementDir } from './core/directions.js';
import { boardFiles } from './core/references.js';
import { takeMoments } from './quality/motion.js';
import { TERMINAL_STAGES, type Job, type JobType } from './core/types.js';

interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

const HELP = `ds-factory — tiny local UI/UX design + front-end changes runtime

Usage:
  ds-factory init [--new] [--yes]     (guided setup; all flags: ds-factory init --help)
  ds-factory init --reconfigure       (change harness, models, design tool, ...)
  ds-factory doctor
  ds-factory brief <file> [--title <title>] [--type design|develop]
  ds-factory run [job|issue]
  ds-factory next [job] [--wait] [--new-chat]   (for the chat that leads the job: says what to do now; --wait: after the person decided; --new-chat: gives the job to a new chat)
  ds-factory note <job> -m "..."      (keeps what you said in the chat, for the planner and for new chats)
  ds-factory status [job] [--json]
  ds-factory approve <job> [--pick A|B|C] [--note "..."]
  ds-factory artwork <job> [<name> <picture file>]
  ds-factory request-changes <job> -m "..." [--type design|develop]
  ds-factory feedback <job> -m "..."
  ds-factory redesign <job> -m "..." [--type design|develop]
  ds-factory retry <job>
  ds-factory stop <job>               (ends the agents that work on it now; retry goes on)
  ds-factory reject <job> -m "..."
  ds-factory reply <job> -m "..."
  ds-factory handoff [job] [--note "..."]
  ds-factory prompt [job]
  ds-factory dashboard [--port 4317]
  ds-factory moments <job folder> <task>   (for the designer: pictures of a moving effect at several moments)

Human checkpoints:
  Approve the plan at plan-review, then approve each design task at design-review.
  With "directions: true" in the config you first pick one of three rough directions for a new look.
  The last task approval is design sign-off. At final-review you see the finished app
  and approve it once more before it is delivered (design jobs). Approvals work only through this CLI
  or the local dashboard, never through GitHub comments.

Job types:
  design   the look has to be decided: plan -> design tasks -> build
  develop  the look is decided or not affected: plan -> build, no design step
  Without --type, intake suggests one. You see it at plan-review and can change it there.

Job references:
  <job> can be a full id (0001-my-feature), a unique id prefix, or a GitHub issue number.

Common flow:
  ds-factory init --new            # or: ds-factory init   (existing project)
  # edit .ds-factory/config.yaml, add mood-board files to docs/references/
  ds-factory brief brief.md
  ds-factory run                   # intake -> plan -> waits at plan-review
  ds-factory approve 0001          # plan approved -> design T1 is queued
  ds-factory run                   # designer -> waits at design-review
  ds-factory approve 0001          # approve each design task; last one = sign-off
  ds-factory run                   # spec -> build -> gate -> review -> approve -> deliver

Exit codes: 0 success, 1 error or doctor found problems.

Run "ds-factory <command> --help" is not needed; this README-style help lists every flag.
Full guide: see the package README.md.
`;

/** Refused when DS_FACTORY_AGENT is set (see agentEnv). A guard rail, not a sandbox. */
const HUMAN_COMMANDS = new Set(['init', 'approve', 'artwork', 'request-changes', 'feedback', 'redesign', 'retry', 'stop', 'reject', 'reply', 'dashboard']);

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | true>;
}

function parseArgs(args: string[], valueFlags: Set<string>): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('-') && arg !== '-') {
      let name = arg;
      let value: string | undefined;
      const eq = arg.indexOf('=');
      if (eq > 0 && arg.startsWith('--')) {
        name = arg.slice(0, eq);
        value = arg.slice(eq + 1);
      }
      const canonical = aliasFlag(name);
      if (valueFlags.has(canonical)) {
        if (value === undefined) {
          const next = args[i + 1];
          if (next === undefined || (next.startsWith('-') && next !== '-')) {
            throw new Error(`Flag ${name} needs a value`);
          }
          value = next;
          i++;
        }
        flags[canonical] = value;
      } else if (value !== undefined) {
        throw new Error(`Flag ${name} does not take a value`);
      } else {
        flags[canonical] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function aliasFlag(name: string): string {
  if (name === '-m') return '--message';
  if (name === '-h') return '--help';
  if (name === '-v') return '--version';
  return name;
}

function packageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function requirePositional(parsed: ParsedArgs, index: number, label: string): string {
  const value = parsed.positionals[index];
  if (!value) throw new Error(`Missing ${label}. Run "ds-factory --help".`);
  return value;
}

function requireMessage(parsed: ParsedArgs): string {
  const msg = parsed.flags['--message'];
  if (typeof msg !== 'string' || !msg.trim()) throw new Error('A message is required: -m "..."');
  return msg;
}

function typeFlag(parsed: ParsedArgs): JobType | undefined {
  const value = parsed.flags['--type'];
  return value === undefined ? undefined : parseJobType(value);
}

function typeLines(job: Job): string[] {
  if (!job.type && ['intake', 'needs-info'].includes(job.stage)) return ['  type: not decided yet (intake suggests one)'];
  const type = jobType(job);
  const by = job.typeBy === 'you' ? ' (chosen by you)' : job.typeBy === 'intake' ? ` (suggested by intake${job.typeReason ? `: ${job.typeReason}` : ''})` : '';
  const lines = [`  type: ${type}${by}`];
  if (job.stage === 'plan-review') {
    const other: JobType = type === 'develop' ? 'design' : 'develop';
    lines.push(`        ${type === 'develop' ? 'No design step.' : 'With design steps.'} To change: ds-factory request-changes ${job.id} --type ${other}`);
  }
  return lines;
}

function repoRootForStatus(cwd: string): string {
  if (!isGitRepo(cwd)) throw new Error('Not inside a git repository. Run "ds-factory init" first.');
  return repoRootOf(cwd);
}

/** What the plan needs pictures for, and what became of each. */
function artworkLines(repoRoot: string, job: Job): string[] {
  return artworkOf(repoRoot, path.join(repoRoot, JOBS_REL, job.id)).map(
    (a) => `${a.name} (${a.size}): ${a.shows} - ${a.path ? path.relative(repoRoot, a.path).replaceAll('\\', '/') : 'missing'}`,
  );
}

function printStatus(repoRoot: string, job: Job, dashboard?: string): string[] {
  const lines: string[] = [];
  lines.push(`${job.id} — ${job.title}`);
  lines.push(`  stage: ${job.stage} (round ${job.round})`);
  lines.push(...typeLines(job));
  lines.push(`  source: ${job.source}${job.issue !== undefined ? ` #${job.issue}` : ''}  delivery: ${job.deliveryMode}`);
  const { branch, worktree } = placeOf(job);
  lines.push(`  branch: ${branch}  worktree: ${worktree}`);
  if (job.scope) lines.push(`  scope: ${job.scope}`);
  if (job.risk) lines.push(`  risk: ${job.risk}  surfaces: ${(job.surfaces ?? []).join(', ') || 'none'}  design_kind: ${job.designKind ?? 'n/a'}`);
  const approved = Object.keys(job.taskApprovals).sort();
  if (approved.length || job.stage === 'design-review' || job.stage === 'design') {
    lines.push(`  design task index: ${job.taskIndex + 1}  approved tasks: ${approved.length ? approved.join(', ') : 'none'}`);
  }
  if (job.direction) lines.push(`  direction: ${job.direction.id} (${job.direction.name})`);
  if (['plan-review', 'direction-review', 'design-review', 'final-review'].includes(job.stage)) for (const line of artworkLines(repoRoot, job)) lines.push(`  picture: ${line}`);
  if (job.stage === 'plan-review') {
    const look = lookOf(path.join(repoRoot, JOBS_REL, job.id));
    if (look.icons) lines.push(`  icons: ${iconTitle(look.icons)}`);
    if (look.effect) lines.push(`  effect: ${look.effect.where} - ${look.effect.looks}`);
  }
  if (job.stage === 'design-review' && job.critic) lines.push(`  critic: ${criticText(job.critic)}`);
  if (job.decisions?.length) lines.push(`  approved: ${job.decisions.map((d) => `${d.what} (${d.via})`).join(', ')}`);
  if (job.planHash) lines.push(`  plan hash: ${job.planHash.slice(0, 16)}…`);
  if (job.designHash) lines.push(`  design hash: ${job.designHash.slice(0, 16)}…`);
  if (job.prUrl) lines.push(`  PR: ${job.prUrl}`);
  if (job.question) lines.push(`  question: ${job.question}`);
  if (job.reason) lines.push(`  reason: ${job.reason}`);
  if (job.error) lines.push(`  error: ${job.error}`);
  if (job.resumeStage) lines.push(`  resume stage: ${job.resumeStage}`);
  if (job.metrics.length) {
    const seconds = Math.round(job.metrics.reduce((a, m) => a + m.seconds, 0));
    const cost = job.metrics.reduce((a, m) => a + (m.costUsd ?? 0), 0);
    const tokens = job.metrics.reduce((a, m) => a + (m.tokens ?? 0), 0);
    lines.push(`  agent calls: ${job.metrics.length}  total time: ${seconds}s${tokens > 0 ? `  tokens: ${tokens.toLocaleString('en-US')}` : ''}${cost > 0 ? `  reported cost: $${cost.toFixed(4)}` : ''}`);
    if (tokens > 0) lines.push('    Every step sends the conversation again, and all steps are counted here. A chat shows only its last step, so its number is much smaller.');
  }
  lines.push('  hints:');
  for (const hint of stageHint(job, dashboard)) lines.push(`    - ${hint}`);
  return lines;
}

function taskProgress(repoRoot: string, job: Job): string {
  if (jobType(job) === 'develop') return ''; // only design tasks are approved one by one
  try {
    const planFile = path.join(repoRoot, JOBS_REL, job.id, 'plan.md');
    if (!fs.existsSync(planFile)) return '';
    const tasks = parsePlan(fs.readFileSync(planFile, 'utf8'));
    return `${Object.keys(job.taskApprovals).length}/${tasks.length} tasks approved`;
  } catch {
    return '';
  }
}

export interface CliDeps extends SetupDeps {
  keepDashboard?: boolean;
}

export async function runCli(argv: string[], ioArg: Partial<CliIO> = {}, cliOpts: CliDeps = {}): Promise<number> {
  const io: CliIO = {
    out: ioArg.out ?? ((line) => process.stdout.write(`${line}\n`)),
    err: ioArg.err ?? ((line) => process.stderr.write(`${line}\n`)),
  };
  const args = argv.filter((a) => a !== '--');
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    io.out(HELP);
    return 0;
  }
  if (args[0] === '--version' || args[0] === '-v') {
    io.out(packageVersion());
    return 0;
  }
  const command = args[0];
  const rest = args.slice(1);

  if (process.env.DS_FACTORY_AGENT && HUMAN_COMMANDS.has(command)) {
    io.err(`Error: "${command}" is a human decision and cannot be run by an agent or a project command.`);
    return 1;
  }

  try {
    switch (command) {
      case 'init': {
        const parsed = parseArgs(rest, INIT_VALUE_FLAGS);
        if (parsed.flags['--help'] === true) {
          io.out(INIT_USAGE);
          return 0;
        }
        return await runInit(process.cwd(), parsed.flags, io.out, cliOpts);
      }
      case 'doctor': {
        const report = runDoctor(process.cwd(), await detectForDoctor(process.cwd(), cliOpts), await missingHere(process.cwd(), cliOpts));
        for (const c of report.checks) io.out(`[${c.status.toUpperCase().padEnd(5)}] ${c.name}: ${c.detail}`);
        io.out(report.ok ? 'Doctor: OK' : 'Doctor: problems found');
        return report.ok ? 0 : 1;
      }
      case 'brief': {
        const parsed = parseArgs(rest, new Set(['--title', '--type']));
        const file = requirePositional(parsed, 0, 'brief file');
        const title = parsed.flags['--title'];
        const job = await createJobFromBrief(process.cwd(), file, typeof title === 'string' ? title : undefined, typeFlag(parsed));
        io.out(`Created job ${job.id} — ${job.title} (delivery: ${job.deliveryMode})`);
        if (job.references) io.out(`References: docs/references/${job.references}/ and the shared ones`);
        const board = boardFiles(jobDir(repoRootOf(process.cwd()), job.id), job);
        if (board) io.out(`Motif board: ${job.motif} (${board.references.length} references, saved with the job)`);
        io.out(`Next: ds-factory run ${job.id}`);
        return 0;
      }
      case 'run': {
        const parsed = parseArgs(rest, new Set());
        const query = parsed.positionals[0];
        const result = await runFactory(process.cwd(), {
          ...(query ? { jobQuery: query } : {}),
          log: (line) => io.out(line),
        });
        for (const m of result.messages) io.out(m);
        if (result.processed.length === 0) {
          io.out('Nothing runnable.');
          return 0;
        }
        const dashboard = await dashboardAddress(result.repoRoot);
        for (const entry of result.processed) {
          const job = loadJob(result.repoRoot, entry.jobId);
          io.out('');
          for (const line of printStatus(result.repoRoot, job, dashboard)) io.out(line);
        }
        return 0;
      }
      case 'next': {
        const parsed = parseArgs(rest, new Set());
        for (const line of await nextStep(process.cwd(), parsed.positionals[0], { wait: parsed.flags['--wait'] === true, newChat: parsed.flags['--new-chat'] === true })) io.out(line);
        return 0;
      }
      case 'status': {
        const parsed = parseArgs(rest, new Set());
        const root = repoRootForStatus(process.cwd());
        const json = parsed.flags['--json'] === true;
        const query = parsed.positionals[0];
        if (query) {
          const job = resolveJob(root, query);
          if (json) io.out(JSON.stringify(job, null, 2));
          else for (const line of printStatus(root, job, await dashboardAddress(root))) io.out(line);
          return 0;
        }
        const jobs = listJobs(root);
        if (json) {
          io.out(JSON.stringify(jobs, null, 2));
          return 0;
        }
        if (jobs.length === 0) {
          io.out('No jobs. Create one with "ds-factory brief <file>".');
          return 0;
        }
        for (const job of jobs) {
          const progress = taskProgress(root, job);
          io.out(
            `${job.id}  [${job.stage}]  ${job.type ? `${job.type}  ` : ''}round ${job.round}${progress ? `  ${progress}` : ''}  ${job.title}${job.reason ? `  (${job.reason})` : ''}`,
          );
        }
        return 0;
      }
      case 'approve': {
        const parsed = parseArgs(rest, new Set(['--note', '--approver', '--pick']));
        const query = requirePositional(parsed, 0, 'job id');
        const note = parsed.flags['--note'];
        const approver = parsed.flags['--approver'];
        const res = await approveJob(process.cwd(), query, {
          ...(typeof note === 'string' ? { note } : {}),
          ...(typeof approver === 'string' ? { approver } : {}),
          ...(typeof parsed.flags['--pick'] === 'string' ? { pick: parsed.flags['--pick'] } : {}),
        });
        io.out(res.message);
        return 0;
      }
      case 'artwork': {
        const parsed = parseArgs(rest, new Set());
        const query = requirePositional(parsed, 0, 'job id');
        const root = repoRootForStatus(process.cwd());
        const name = parsed.positionals[1];
        if (!name) {
          const lines = artworkLines(root, resolveJob(root, query));
          for (const line of lines.length ? lines : ['The plan asks for no pictures.']) io.out(line);
          return 0;
        }
        io.out((await addArtwork(root, query, name, fs.readFileSync(path.resolve(requirePositional(parsed, 2, 'picture file'))))).message);
        return 0;
      }
      case 'request-changes': {
        const parsed = parseArgs(rest, new Set(['--message', '--type']));
        const query = requirePositional(parsed, 0, 'job id');
        const type = typeFlag(parsed);
        const message = type && parsed.flags['--message'] === undefined ? '' : requireMessage(parsed);
        const res = await requestChanges(process.cwd(), query, message, type);
        io.out(res.message);
        return 0;
      }
      case 'feedback': {
        const parsed = parseArgs(rest, new Set(['--message']));
        const query = requirePositional(parsed, 0, 'job id');
        const res = await feedbackJob(process.cwd(), query, requireMessage(parsed));
        io.out(res.message);
        return 0;
      }
      case 'redesign': {
        const parsed = parseArgs(rest, new Set(['--message', '--type']));
        const query = requirePositional(parsed, 0, 'job id');
        const res = await redesignJob(process.cwd(), query, requireMessage(parsed), typeFlag(parsed));
        io.out(res.message);
        return 0;
      }
      case 'retry': {
        const parsed = parseArgs(rest, new Set());
        const query = requirePositional(parsed, 0, 'job id');
        const res = await retryJob(process.cwd(), query);
        io.out(res.message);
        return 0;
      }
      case 'stop': {
        io.out((await stopJob(process.cwd(), requirePositional(parseArgs(rest, new Set()), 0, 'job id'))).message);
        return 0;
      }
      case 'reject': {
        const parsed = parseArgs(rest, new Set(['--message']));
        const query = requirePositional(parsed, 0, 'job id');
        const res = await rejectJob(process.cwd(), query, requireMessage(parsed));
        io.out(res.message);
        return 0;
      }
      case 'reply': {
        const parsed = parseArgs(rest, new Set(['--message']));
        const query = requirePositional(parsed, 0, 'job id');
        const res = await replyJob(process.cwd(), query, requireMessage(parsed));
        io.out(res.message);
        return 0;
      }
      case 'note': {
        const parsed = parseArgs(rest, new Set(['--message']));
        const root = repoRootOf(process.cwd());
        const job = resolveJob(root, requirePositional(parsed, 0, 'job id'));
        addChatNote(root, job.id, requireMessage(parsed));
        writeHandoff(root, job.id);
        io.out(`Saved for ${job.id}.${['intake', 'needs-info', 'plan'].includes(job.stage) ? ' The planner reads it.' : ' New chats read it. The plan is made already, so to change the work the person asks for changes or gives feedback.'}`);
        return 0;
      }
      case 'handoff': {
        const parsed = parseArgs(rest, new Set(['--message', '--note']));
        const jobRef = parsed.positionals[0];
        const note = typeof parsed.flags['--note'] === 'string'
          ? parsed.flags['--note']
          : (typeof parsed.flags['--message'] === 'string' ? parsed.flags['--message'] : undefined);
        const res = writeHandoff(process.cwd(), jobRef, note);
        io.out(`Handoff written: ${res.path}`);
        if (res.jobId) io.out(`Job: ${res.jobId}`);
        io.out('Next session: read docs/handoff-current.md and continue from "Next".');
        return 0;
      }
      case 'moments': {
        const [folder, id] = parseArgs(rest, new Set()).positionals;
        if (!folder || !id) throw new Error('Usage: ds-factory moments <job folder> <task>');
        const task = parsePlan(fs.readFileSync(path.join(folder, 'plan.md'), 'utf8'), true).find((t) => t.id === id);
        if (!task) throw new Error(`The plan has no task ${id}`);
        const files = await takeMoments(path.resolve(folder), task, movementDir(path.resolve(folder), id));
        for (const file of files) io.out(file);
        if (files.length === 0) io.out('Nothing moves in the pages of this task.');
        return 0;
      }
      case 'prompt': {
        const parsed = parseArgs(rest, new Set());
        const cwd = process.cwd();
        const root = repoRootForStatus(cwd);
        const query = parsed.positionals[0];
        const job = query ? resolveJob(root, query) : listJobs(root).find((j) => !TERMINAL_STAGES.includes(j.stage));
        if (!job) {
          io.out('No active job. Create one with "ds-factory brief <file>".');
          return 0;
        }
        const dir = path.join(root, JOBS_REL, job.id);
        io.out(`Job: ${job.id}`);
        io.out(`Stage: ${job.stage}`);
        const next: string[] = [];
        if (job.stage === 'plan-review') next.push(`ds-factory approve ${job.id}`, `ds-factory request-changes ${job.id} -m "..."`);
        else if (job.stage === 'direction-review') next.push(`ds-factory approve ${job.id} --pick A`, `ds-factory request-changes ${job.id} -m "..."`);
        else if (job.stage === 'design-review' || job.stage === 'final-review') next.push(`ds-factory approve ${job.id}`, `ds-factory request-changes ${job.id} -m "..."`);
        else if (job.stage === 'needs-info') next.push(`ds-factory reply ${job.id} -m "..."`);
        else if (job.stage === 'needs-human') next.push(`ds-factory retry ${job.id}`, `ds-factory feedback ${job.id} -m "..."`);
        else if (job.stage !== 'done' && job.stage !== 'rejected') next.push(`ds-factory run ${job.id}`);
        if (next.length) io.out(`Next:\n${next.join('\n')}`);
        if (job.stage === 'plan') io.out(`Expected output: ${path.join(dir, 'plan.md')}`);
        if (job.stage === 'design') {
          const plan = fs.existsSync(path.join(dir, 'plan.md')) ? parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')) : [];
          const task = needsDirections(job, dir) ? DIRECTIONS : plan[job.taskIndex]?.id;
          if (task) {
            io.out(`Expected notes: ${path.join(dir, 'design', task, 'notes.md')}`);
            io.out(`Expected previews: ${path.join(dir, 'design', task, 'previews')}`);
          }
        }
        if (job.stage === 'spec') io.out(`Expected output: ${path.join(dir, 'spec.md')}`);
        if (job.stage === 'build') io.out(`Expected output: ${path.join(dir, 'build.md')}`);
        if (job.stage === 'review') io.out(`Expected output: ${path.join(dir, `round-${job.round}`, 'review-*.md')}`);
        io.out(`Handoff: ${path.join(repoRootOf(cwd), 'docs', 'handoff-current.md')}`);
        io.out(`Session mode: read the role prompt printed by "ds-factory run" and write the expected artifact.`);
        return 0;
      }
      case 'dashboard': {
        const parsed = parseArgs(rest, new Set(['--port']));
        const portRaw = parsed.flags['--port'];
        const port = typeof portRaw === 'string' ? Number(portRaw) : 4317;
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer between 0 and 65535');
        const handle = await startDashboard(process.cwd(), port);
        io.out(`ds-factory dashboard: ${handle.url}`);
        io.out('Loopback only. Mutations need the session token in this URL. Press Ctrl+C to stop.');
        if (cliOpts.keepDashboard === false) {
          await handle.close();
          return 0;
        }
        await new Promise<void>((resolve) => {
          const stop = (): void => {
            handle
              .close()
              .catch(() => {})
              .finally(() => resolve());
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        });
        return 0;
      }
      default:
        io.err(`Unknown command "${command}". Run "ds-factory --help".`);
        return 1;
    }
  } catch (err) {
    io.err(`Error: ${(err as Error).message}`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const thisPath = fileURLToPath(import.meta.url);
let invokedDirectly = false;
if (invokedPath !== '') {
  try {
    invokedDirectly = fs.realpathSync(invokedPath) === fs.realpathSync(thisPath);
  } catch {
    invokedDirectly = invokedPath === thisPath;
  }
}
if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
