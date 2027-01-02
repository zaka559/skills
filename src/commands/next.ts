import path from 'node:path';
import { chatSize, currentChat, type CurrentChat } from '../adapters/leadChat.js';
import { openChatWindow } from '../adapters/chatWindow.js';
import { newOpencodeChat } from '../adapters/opencode.js';
import type { ChatSize } from '../adapters/claudeChat.js';
import { startRun, type StartRun } from '../core/background.js';
import { chatLimit, onlyDashboardApproves, resolveRole } from '../core/config.js';
import { dashboardAddress } from '../core/dashboardAddress.js';
import { ensureDir } from '../core/fs.js';
import { isGitRepo, repoRootOf } from '../core/git.js';
import { jobDir, listJobs, loadJob, resolveJob } from '../core/jobs.js';
import { isJobLocked, isRunActive } from '../core/lock.js';
import { changedAt, isSaved, lastChat, LEAD_CHAT_MS, leadChat, openRoles, takeOverMessage, writeLeadChat, writeOpenRole, type OpenRole } from '../core/openRoles.js';
import { stageHint } from '../core/stageHint.js';
import { RUNNABLE_STAGES, TERMINAL_STAGES, type Job, type PersonDecision } from '../core/types.js';
import { writeHandoff } from './handoff.js';

/** Shorter than the time that a harness gives one command. */
const WAIT_MS = 90_000;
/** Both reviewers open their role at almost the same time. */
const SETTLE_MS = 1500;
/** How often to look while the person decides. */
const HOLD_MS = 1000;
/** Ends before the chat counts as closed. */
const HOLD_LIMIT_MS = LEAD_CHAT_MS - 60_000;
/** A decision that starts the agents does so at once. After this time it was "Approve only". */
const ONLY_MS = 8_000;
/** How often to look at the size of the chat while it waits. The person may talk with it about other things. */
const SIZE_MS = 60_000;
/** Another job is running when the run does not get to this one. */
const OTHER_JOB_MS = 10_000;
/** How often a role is handed out without a file or a note, before the person hears about it. */
const MAX_HANDOUTS = 3;
/** The rest of a long note is in the job folder. */
const MAX_NOTE = 500;

interface NextDeps {
  startRun?: StartRun;
  chat?: CurrentChat;
  size?: (chat: CurrentChat | undefined, opencode: string, cwd: string) => Promise<ChatSize | undefined>;
  waitMs?: number;
  /** Wait for the decision of the person too, however long it takes. */
  wait?: boolean;
  onlyMs?: number;
  /** Give the job to a new chat. */
  newChat?: boolean;
  openWindow?: typeof openChatWindow;
  /** How Claude Code was started. Only in a terminal can ds-factory open a window like it. */
  entrypoint?: string;
  /** A person decides, so agents that ds-factory started may not run those commands. */
  agent?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const count = (n: number): string => n.toLocaleString('en-US');
const hints = (job: Job, dashboard?: string): string[] => stageHint(job, dashboard).map((line) => `- ${line}`);
const again = (job: Job): string => `npx ds-factory next ${job.id}`;

/** A new chat starts with its own instructions and tools, so it only helps when this one has grown well beyond that. */
export const isFull = (size: ChatSize | undefined, limit: number): boolean => size !== undefined && size.now >= limit && size.now - size.start >= limit * 0.3;

const SAVE_REMARKS = (job: Job): string => `npx ds-factory note ${job.id} -m "..."`;

/** In two steps, because only the chat knows what the person said in it. */
function fullLines(job: Job, size: ChatSize, limit: number): string[] {
  const part = size.window ? `, which is ${Math.round((size.now / size.window) * 100)}% of the memory of its model` : '';
  return [
    `This chat is full: ${count(size.now)} tokens${part}, and the limit is ${count(limit)}. Long chats forget and mix things up, so it gets no more work. Do not start another helper here.`,
    '',
    `1. Did the person say something here about the job that a new chat has to know, such as a wish or a reason? Save each one in their own words: ${SAVE_REMARKS(job)}`,
    '   Approvals, answers and change requests are saved already. Save nothing of your own.',
    `2. Then run: ${again(job)} --new-chat`,
  ];
}

const WHERE = { dashboard: 'in the dashboard', terminal: 'in a terminal', chat: 'in a chat' };

function decisionLines({ did, note, via }: PersonDecision): string[] {
  const said = note?.replace(/\s+/g, ' ') ?? '';
  return [`The person ${did} ${WHERE[via]}.`, ...(said ? [`Their note: "${said.length > MAX_NOTE ? `${said.slice(0, MAX_NOTE)}... (shortened)` : said}"`] : [])];
}

/** What the person does when nothing else can open the new chat. */
const forceLines = (job: Job): string[] => [
  'Tell the person that this chat is full and that the job is saved. To go on, they open a new chat in this project and paste this line:',
  '',
  `  ${takeOverMessage(job.id)}`,
  '',
  'Then stop. This chat gets no more work for this job.',
];

/** Saves where the job stands and starts the chat that goes on. */
async function moveToNewChat(repoRoot: string, job: Job, logDir: string, chat: CurrentChat | undefined, opencode: string, deps: NextDeps): Promise<string[]> {
  const message = takeOverMessage(job.id);
  const told = lastChat(logDir)?.told;
  const settings = resolveRole(job.config, 'planner');
  // Before the new chat starts, because that one writes its own name here.
  writeLeadChat(logDir, { ...(chat ? { id: chat.id } : {}), at: Date.now(), full: true, moved: Date.now(), ...(told ? { told } : {}) });
  writeHandoff(repoRoot, job.id, undefined, [`In a new chat: ${message}`]);
  const title = `ds-factory: ${job.title}`.slice(0, 80);
  if (chat?.harness === 'opencode' && settings.openChat && (await newOpencodeChat(opencode, chat.id, title, message, repoRoot))) {
    return [`A new chat leads job ${job.id} now: "${title}". It has started by itself.`, 'Tell the person to go on in that chat, and stop. This chat gets no more work for this job.'];
  }
  const entrypoint = deps.entrypoint ?? process.env.CLAUDE_CODE_ENTRYPOINT;
  if (chat?.harness === 'claude' && settings.openChat && entrypoint === 'cli') {
    const req = { role: 'planner' as const, prompt: '', cwd: repoRoot, harness: settings.harnessName, command: settings.command, extraArgs: settings.extraArgs, modelId: '', timeoutMs: 0, logDir, firstMessage: message };
    if (await (deps.openWindow ?? openChatWindow)(req, '')) {
      return [`A new chat window leads job ${job.id} now. It has started by itself.`, 'Tell the person to go on in that window, and stop. This chat gets no more work for this job.'];
    }
  }
  if (chat?.harness === 'claude' && settings.openChat) {
    return [
      'If your app gives you a tool that starts a new session or offers one to the person, use it now: in this project folder itself, without a worktree, with an empty memory, and with exactly this as its first message:',
      '',
      `  ${message}`,
      '',
      'Without such a tool, or when it does not work:',
      ...forceLines(job).slice(0, 1),
      '',
      'In both cases stop after that. This chat gets no more work for this job.',
    ];
  }
  return forceLines(job);
}

/** A role that works a second time looks the same as the first time, so the chat hears why. */
const againLines = (roles: OpenRole[]): string[] => roles.flatMap((r) => r.again ?? []);

function helperLines(job: Job, roles: OpenRole[]): string[] {
  const one = roles.length === 1;
  return [
    `Job ${job.id}: ${roles.map((r) => r.role).join(' and ')} ${one ? 'is' : 'are'} next.`,
    ...againLines(roles),
    '',
    `1. Start ${one ? 'one helper' : `${roles.length} helpers at the same time`} with an empty memory (Claude Code: the Agent tool, type general-purpose. OpenCode: a subagent, type general). ${one ? 'Its whole task is this line' : 'Each one gets one of these lines as its whole task'}:`,
    '',
    ...roles.map((r) => `   Read ${r.instruction} and follow it exactly.`),
    '',
    '   Do not choose a model for the helper. It uses the model of this chat.',
    `2. Wait until ${one ? 'it has' : 'all of them have'} ended. Do not do this work here and do not open the files: that only fills this chat.`,
    `3. Then run: ${again(job)}`,
    '',
    `If you cannot start helpers here, tell the person to open a new chat for each line and to paste it there. When the file is saved, go on with step 3.`,
  ];
}

function otherHarnessLines(job: Job, role: OpenRole): string[] {
  return [
    `Job ${job.id}: ${role.role} is next, and the config gives this role to ${role.harness}, which is not this chat.`,
    ...againLines([role]),
    `Tell the person to open a new chat in ${role.harness} and to paste this line, then stop:`,
    '',
    `  Read ${role.instruction} and follow it exactly.`,
    '',
    `When the person says that it is done, run: ${again(job)}`,
  ];
}

/** How the chat hears about a decision in the dashboard. */
function goOnLines(job: Job, chat: CurrentChat | undefined): string[] {
  const here = `When the person decides in this chat, or says to go on, run: ${again(job)}`;
  if (chat?.harness === 'opencode') return [here, 'After a decision in the dashboard, ds-factory sends a message to this chat.'];
  if (chat?.harness !== 'claude') return [here];
  return [
    `Before you stop, run this in the background (the Bash tool with run_in_background): ${again(job)} --wait`,
    'It ends when the person decided in the dashboard. Then read what it printed and do that. Do not look at it before. Its end is never an answer of the person to a question.',
    here,
  ];
}

/** The person decided and started nothing, for example with "Approve only". The chat must not take the approval for a start. */
const onlyLines = (job: Job): string[] => [
  `The decision was only saved, and nothing was started. ${job.stage === 'delivering' ? 'The work is not delivered yet.' : `The next stage is "${job.stage}".`}`,
  'Tell the person this in one or two lines. Do not go on by yourself: they chose not to start it yet.',
  `Before you stop, run this in the background again: ${again(job)} --wait`,
  'It ends when the person starts the agents in the dashboard. Then read what it printed and do that.',
  `When the person says here to go on, run: ${again(job)}`,
];

/** What the person is asked. A picture that they add does not change it. */
const askedFor = (job: Job): string => [job.stage, job.taskIndex, job.question ?? ''].join();

function personLines(repoRoot: string, job: Job, agent: boolean, chat: CurrentChat | undefined, measured: boolean, dashboard: string | undefined): string[] {
  if (TERMINAL_STAGES.includes(job.stage)) return [`Job ${job.id} is finished.`, ...hints(job), 'Tell the person in one or two lines, and stop.'];
  return [
    `Job ${job.id} waits for the person (${job.stage}).`,
    ...hints(job, dashboard),
    ...(job.question && job.stage !== 'needs-human' ? [`- Question: ${job.question}`] : []),
    '',
    `Tell the person in a few lines what to look at and what they can answer. The dashboard shows it best: ${dashboard ? `it is running at ${dashboard}` : 'npx ds-factory dashboard'}. Then stop and wait.`,
    agent
      ? 'You cannot run these commands. The person decides in the dashboard or in a terminal of their own.'
      : 'Never decide for the person. When they decide here, run exactly the command for what they said.',
    ...(!agent && /-review$/.test(job.stage) && onlyDashboardApproves(repoRoot, job) ? ['This project takes approvals only in the dashboard, so do not run "approve" here. Changes that the person asks for here are fine.'] : []),
    ...goOnLines(job, chat),
    `When the person says something about the job that is no decision but has to last, such as a wish or a reason, save it in their own words: ${SAVE_REMARKS(job)}`,
    ...(measured ? [] : [`ds-factory cannot see how full this chat is. When it gets long, or was shortened by itself, run: ${again(job)} --new-chat`]),
    'The next roles use the model of this chat. To give the next role another one, the person changes it here before going on.',
  ];
}

function pickJob(repoRoot: string, query?: string): Job {
  if (query) return resolveJob(repoRoot, query);
  const open = listJobs(repoRoot).filter((j) => !TERMINAL_STAGES.includes(j.stage));
  const job = open.find((j) => isJobLocked(jobDir(repoRoot, j.id))) ?? open.find((j) => RUNNABLE_STAGES.includes(j.stage)) ?? open[0];
  if (!job) throw new Error('No open job. Create one with "ds-factory brief <file>".');
  return job;
}

/**
 * The next step for the chat that leads the job. Starts the run when none is active, waits until a role or the person is
 * next, and says what the chat has to do. The chat itself stays small, because helpers do the work.
 */
export async function nextStep(cwd: string, query?: string, deps: NextDeps = {}): Promise<string[]> {
  if (!isGitRepo(cwd)) throw new Error('Not inside a git repository. Run "ds-factory init" in your project first.');
  const repoRoot = repoRootOf(cwd);
  let job = pickJob(repoRoot, query);
  const dir = jobDir(repoRoot, job.id);
  const logDir = path.join(dir, 'logs');
  ensureDir(logDir);
  const agent = deps.agent ?? Boolean(process.env.DS_FACTORY_AGENT);
  const chat = 'chat' in deps ? deps.chat : currentChat();
  const settings = resolveRole(job.config, 'planner');
  if (settings.mode === 'cli') throw new Error(`ds-factory runs the agents of this job itself (mode: cli). Use "ds-factory run ${job.id}".`);

  const openCommand = Object.values(job.config.harnesses).find((h) => /open/.test(h.command))?.command ?? 'opencode';
  const size = await (deps.size ?? chatSize)(chat, openCommand, repoRoot);
  const limit = chatLimit(settings.chatLimit, size?.window);
  const full = isFull(size, limit);
  const opencode = chat?.harness === 'opencode' ? openCommand : undefined;
  const last = lastChat(logDir);
  // A chat that gave the job away stays out of it, also when the person writes in it again.
  if (chat && last?.moved && last.id === chat.id) return ['This chat is full, and it gave the job to a new one.', ...forceLines(job)];
  if (chat && full && last?.id && last.id !== chat.id && leadChat(logDir)) return [`Another chat leads job ${job.id} now, and this one is full. Tell the person to go on there, and stop.`];
  if (deps.newChat) return moveToNewChat(repoRoot, job, logDir, chat, openCommand, deps);
  const began = Date.now();
  const told = last?.told;
  writeLeadChat(logDir, { ...(chat ? { id: chat.id } : {}), at: began, full, ...(opencode ? { opencode } : {}), ...(told ? { told } : {}) });
  /** Says a decision once, and first. In a chat an agent typed it, so the chat knows it already. */
  const withDecision = (lines: string[]): string[] => {
    const made = job.lastDecision;
    const lead = lastChat(logDir);
    if (!made || made.at === told) return lines;
    if (lead?.at === began) writeLeadChat(logDir, { ...lead, told: made.at });
    return made.via === 'chat' ? lines : [...decisionLines(made), '', ...lines];
  };

  const wait = deps.wait === true && !full;
  /** With `wait`: what the person was asked when the waiting began. */
  let asked: string | undefined;
  let decidedAt = 0;
  let ran = false;
  let ended: { problem?: string } | undefined;
  let running = false;
  let seen = '';
  let seenAt = 0;
  let notOurs = 0;
  let sizedAt = began;
  while (Date.now() - began < (deps.waitMs ?? (wait ? HOLD_LIMIT_MS : WAIT_MS))) {
    // Only the last command of the chat hands out work, or two helpers would get the same role.
    if (wait && leadChat(logDir)?.at !== began) return [`The chat went on with job ${job.id} in another way. There is nothing to do here.`];
    if (wait && Date.now() - sizedAt > SIZE_MS) {
      sizedAt = Date.now();
      const grown = await (deps.size ?? chatSize)(chat, openCommand, repoRoot);
      // Without the waiting, it says what a full chat has to do.
      if (isFull(grown, chatLimit(settings.chatLimit, grown?.window))) return nextStep(cwd, job.id, { ...deps, wait: false });
    }
    // In this order, because a run saves the job before it ends.
    const active = isRunActive(repoRoot);
    job = loadJob(repoRoot, job.id);
    if (!active) {
      if (!RUNNABLE_STAGES.includes(job.stage)) {
        if (wait && !ran && !TERMINAL_STAGES.includes(job.stage) && (asked ??= askedFor(job)) === askedFor(job)) {
          await sleep(HOLD_MS);
          continue;
        }
        const lines = withDecision(personLines(repoRoot, job, agent, chat, size !== undefined, await dashboardAddress(repoRoot)));
        return full && !TERMINAL_STAGES.includes(job.stage) ? [...lines, '', ...fullLines(job, size!, limit)] : lines;
      }
      if (full) return fullLines(job, size!, limit);
      if (ended) return withDecision([`The run of job ${job.id} stopped: ${ended.problem ?? 'without a reason'}`, 'Tell the person this, and stop.']);
      if (wait) {
        if (ran) return withDecision([`The run of job ${job.id} stopped before its next step.`, `Tell the person this. To go on, run: ${again(job)}`]);
        // Waiting never starts the agents. It says once that nothing runs, and then waits for the person to start them.
        decidedAt ||= Date.now();
        if (job.lastDecision && job.lastDecision.at !== told && Date.now() - decidedAt > (deps.onlyMs ?? ONLY_MS)) return withDecision(onlyLines(job));
        await sleep(HOLD_MS);
        continue;
      }
      if (!running) {
        running = true;
        (deps.startRun ?? startRun)(repoRoot, job.id, path.join(logDir, `run-${Date.now()}.log`), (problem) => {
          ended = { ...(problem ? { problem } : {}) };
        }, { DS_FACTORY_LED: '1' });
      }
    } else if (!isJobLocked(dir)) {
      if (wait) {
        await sleep(HOLD_MS);
        continue;
      }
      notOurs ||= Date.now();
      if (Date.now() - notOurs > OTHER_JOB_MS) return ['Another job is running, and only one runs at a time.', `When it is done, run: ${again(job)}`];
    } else {
      notOurs = 0;
      ran = true;
      const roles = openRoles(logDir).filter((r) => !isSaved(r));
      const state = roles.map((r) => `${r.role}:${r.startedAt}`).join();
      if (state !== seen) {
        seen = state;
        seenAt = Date.now();
      } else if (roles.length > 0 && Date.now() - seenAt >= SETTLE_MS) {
        return full ? fullLines(job, size!, limit) : withDecision(handOut(repoRoot, logDir, job, roles, chat));
      }
    }
    await sleep(300);
  }
  if (wait && RUNNABLE_STAGES.includes(job.stage)) return withDecision([`The agents of job ${job.id} were not started. When the person says to go on, run: ${again(job)}`]);
  if (asked !== undefined) return [`Job ${job.id} still waits for the person. Nothing was decided, so there is nothing to do. Do not wait again until the person writes here.`];
  return withDecision([`Job ${job.id} is still working (${job.stage}). No helper is needed for this part.`, `Run again: ${again(job)}`]);
}

function handOut(repoRoot: string, logDir: string, job: Job, roles: OpenRole[], chat: CurrentChat | undefined): string[] {
  const foreign = chat && roles.find((r) => !r.harness.toLowerCase().includes(chat.harness === 'claude' ? 'claude' : 'open'));
  // A note is progress, so only the times without one count.
  const stuck = roles.find((r) => r.handedOut >= MAX_HANDOUTS && changedAt(r.progress) <= (r.handedOutAt ?? 0));
  for (const role of roles) {
    const handedOut = stuck ? 0 : changedAt(role.progress) > (role.handedOutAt ?? 0) ? 1 : role.handedOut + 1;
    writeOpenRole(logDir, { ...role, handedOut, handedOutAt: Date.now(), ...(chat ? { chat: chat.id } : {}) });
  }
  if (stuck) {
    return [
      `The task of the ${stuck.role} was handed out ${MAX_HANDOUTS} times, and its file is still not there: ${path.relative(repoRoot, stuck.output ?? stuck.instruction).replaceAll('\\', '/')}`,
      'Tell the person this, and what the last helper reported if there was one. Then stop.',
      `To try once more, run: ${again(job)}`,
    ];
  }
  if (foreign) return otherHarnessLines(job, foreign);
  const later = roles.length === 1 && roles[0].handedOut > 0;
  const note = later && changedAt(roles[0].progress) > (roles[0].handedOutAt ?? 0) ? 'A helper worked on this task, stopped early and left a note. The next one goes on from there.' : 'This task was handed out before, and its file is not there yet. If a helper still works on it, wait for that one. Otherwise start one now.';
  return [...(later ? [note, ''] : []), ...helperLines(job, roles)];
}
