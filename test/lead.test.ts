// Chat mode: one chat leads the job with "ds-factory next", and helpers of that chat do the work.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agent, brief, NOTES, PNG, withRepo, write } from './agent.js';
import { commitAll, createTestEnv } from './helpers.js';
import { claudeChatSize, claudeChatTokens, claudePictures, claudeWindow } from '../src/adapters/claudeChat.js';
import { currentChat } from '../src/adapters/leadChat.js';
import { opencodeChatSize, opencodeChatUsage, picturesFromChat } from '../src/adapters/opencode.js';
import { runSessionAgent } from '../src/adapters/session.js';
import { approveJob, requestChanges } from '../src/commands/actions.js';
import { isFull, nextStep } from '../src/commands/next.js';
import type { StartRun } from '../src/core/background.js';
import { chatLimit, loadConfig, resolveRole } from '../src/core/config.js';
import { dashboardAddress } from '../src/core/dashboardAddress.js';
import { runFactory } from '../src/core/engine.js';
import { jobDir, loadJob } from '../src/core/jobs.js';
import { addChatNote } from '../src/core/messages.js';
import { openRoles, waitsForChat, writeLeadChat, writeOpenRole } from '../src/core/openRoles.js';
import type { AgentRequest, Role } from '../src/core/types.js';
import { startDashboard } from '../src/dashboard/server.js';

const CHAT = { harness: 'opencode' as const, id: 'chat-1' };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const small = async () => ({ start: 10_000, now: 12_000 });

function chatMode(repo: string, session = '{ open: false }'): void {
  const file = path.join(repo, '.ds-factory', 'config.yaml');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('    mode: cli\n', `    mode: session\n    session: ${session}\n`));
  commitAll(repo, 'chore: chat mode'); // a merge needs a clean project
}

/** The run in this process instead of in one of its own. */
const inProcess: StartRun = (root, id, _log, done, env = {}) => {
  delete process.env.DS_FACTORY_LED;
  Object.assign(process.env, env);
  runFactory(root, { jobQuery: id }).then(() => done(), (err: Error) => done(err.message));
};

const instructionsIn = (lines: string[]): string[] => lines.flatMap((l) => /^ +Read (.+) and follow it exactly\.$/.exec(l)?.[1] ?? []);

/** What a helper does: it knows only the file that it was told to read. */
async function help(instruction: string, work = agent()): Promise<Role> {
  const text = fs.readFileSync(instruction, 'utf8');
  const find = (label: string): string => new RegExp(`${label}: (.+)`).exec(text)![1].trim();
  const role = find('Role') as Role;
  const prompt = text.slice(text.indexOf('\n# Role prompt\n'));
  assert.ok(prompt.length > 200, 'the whole task is in this one file');
  await work({ role, prompt, cwd: find('Working directory of this role'), outputPath: find('Write the required artifact to') } as AgentRequest);
  return role;
}

test('lead chat: one chat brings a job from the brief to the end, and stops only for the person', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    chatMode(repo);
    const id = brief(repo, env);
    const did: string[] = [];
    const stops: string[] = [];
    for (let i = 0; i < 40 && loadJob(repo, id).stage !== 'done'; i++) {
      const lines = await nextStep(repo, id, { startRun: inProcess, chat: CHAT, size: small });
      const work = instructionsIn(lines);
      if (work.length > 0) did.push((await Promise.all(work.map((w) => help(w)))).join('+'));
      else if (/waits for the person/.test(lines[0])) {
        stops.push(loadJob(repo, id).stage);
        assert.match(lines.join('\n'), /Never decide for the person/);
        assert.match(lines.join('\n'), /Next: npx ds-factory approve /);
        await approveJob(repo, id);
      }
    }
    const job = loadJob(repo, id);
    assert.equal(job.stage, 'done', job.error);
    assert.deepEqual(stops, ['plan-review', 'design-review']);
    assert.deepEqual(did.slice(0, 3), ['intake', 'planner', 'designer']);
    assert.ok(did.includes('reviewer-code+reviewer-design'), `the reviewers work at the same time, each as its own helper: ${did.join(', ')}`);
    assert.deepEqual(openRoles(path.join(jobDir(repo, id), 'logs')), []);
    assert.match((await nextStep(repo, id, { chat: CHAT, size: small })).join('\n'), /is finished/);
  });
});

test('lead chat: a helper that saved nothing is replaced, and after three the person hears about it', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    chatMode(repo);
    const id = brief(repo, env);
    const next = () => nextStep(repo, id, { startRun: inProcess, chat: CHAT, size: small });
    const [first] = instructionsIn(await next());
    const second = await next();
    assert.match(second.join('\n'), /was handed out before, and its file is not there yet\. If a helper still works on it, wait for that one\. Otherwise start one now/);
    assert.doesNotMatch(second.join('\n'), /last helper/, 'nobody can know whether one was started');
    assert.deepEqual(instructionsIn(second), [first], 'the same work');
    await next();
    const stuck = await next();
    assert.match(stuck[0], /task of the intake was handed out 3 times, and its file is still not there/);
    assert.deepEqual(instructionsIn(stuck), []);
    await help(instructionsIn(await next())[0]);
    const planner = instructionsIn(await next())[0];
    assert.equal(await help(planner), 'planner');
    assert.match((await next())[0], /waits for the person \(plan-review\)/);
  });
});

test('lead chat: at the limit it gets no more work, saves the remarks and gives the job to a new chat', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    chatMode(repo, '{ open: false, limit: 50000 }');
    const id = brief(repo, env);
    const starts: string[] = [];
    const startRun: StartRun = (...args) => { starts.push(args[1]); inProcess(...args); };
    const large = async () => ({ start: 20_000, now: 60_000, window: 200_000 });
    const full = await nextStep(repo, id, { startRun, chat: CHAT, size: large });
    assert.match(full.join('\n'), /60,000 tokens, which is 30% of the memory of its model, and the limit is 50,000/);
    assert.match(full.join('\n'), new RegExp(`npx ds-factory note ${id} -m[\\s\\S]*npx ds-factory next ${id} --new-chat`));
    assert.deepEqual([starts, instructionsIn(full)], [[], []]);
    addChatNote(repo, id, 'never use\nneon colors');
    const line = `Read docs/handoff-current.md. Then run "npx ds-factory next ${id}" and do what it prints.`;
    assert.ok((await nextStep(repo, id, { startRun, chat: CHAT, size: large, newChat: true })).join('\n').includes(line));
    const handoff = fs.readFileSync(path.join(repo, 'docs', 'handoff-current.md'), 'utf8');
    assert.ok(handoff.includes(line));
    assert.match(handoff, /said in the chat: never use neon colors/);
    assert.match((await nextStep(repo, id, { startRun, chat: CHAT, size: small }))[0], /gave the job to a new one/, 'the old chat stays out, also when it looks small again');
    assert.deepEqual(starts, []);
    // The new chat goes on, and a chat that cannot be measured has no limit.
    await help(instructionsIn(await nextStep(repo, id, { startRun, chat: { ...CHAT, id: 'chat-2' }, size: async () => undefined }))[0]);
    const planner = instructionsIn(await nextStep(repo, id, { startRun, chat: { ...CHAT, id: 'chat-2' }, size: small }))[0];
    assert.match(fs.readFileSync(planner, 'utf8'), /said in the chat[\s\S]*never use neon colors/);
    await help(planner);
    const waits = await nextStep(repo, id, { startRun, chat: { ...CHAT, id: 'chat-2' }, size: async () => undefined });
    assert.match(waits[0], /plan-review/);
    assert.match(waits.join('\n'), /cannot see how full this chat is[\s\S]*--new-chat/);
  });
  assert.equal(isFull({ start: 90_000, now: 101_000 }, 100_000), false, 'a new chat would not be smaller');
  assert.equal(isFull({ start: 80_000, now: 111_000 }, 100_000), true);
  assert.equal(isFull(undefined, 100_000), false);
});

test('lead chat: agents that ds-factory started cannot decide, and cli mode has no lead chat', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await assert.rejects(nextStep(repo, id, { chat: CHAT, size: small }), /mode: cli/);
  });
  await withRepo(async (repo, env) => {
    chatMode(repo);
    const id = brief(repo, env);
    const next = () => nextStep(repo, id, { startRun: inProcess, chat: CHAT, size: small, agent: true });
    await help(instructionsIn(await next())[0]);
    await help(instructionsIn(await next())[0]);
    const lines = (await next()).join('\n');
    assert.match(lines, /You cannot run these commands/);
    assert.doesNotMatch(lines, /run exactly the command/);
  });
});

test('lead chat: a role of another harness is for a chat of that harness', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    chatMode(repo);
    const id = brief(repo, env);
    const lines = await nextStep(repo, id, { startRun: inProcess, chat: { harness: 'claude', id: 'c' }, size: small });
    assert.match(lines.join('\n'), /open a new chat in opencode/);
    await help(instructionsIn(lines)[0]);
    await help(instructionsIn(await nextStep(repo, id, { startRun: inProcess, chat: CHAT, size: small }))[0]);
    assert.match((await nextStep(repo, id, { startRun: inProcess, chat: CHAT, size: small }))[0], /plan-review/);
  });
});

test('lead chat: it waits for a decision in the dashboard and then goes on by itself', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    chatMode(repo);
    const id = brief(repo, env);
    const chat = { harness: 'claude' as const, id: 'c' };
    const file = path.join(repo, '.ds-factory', 'config.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8')); // the roles of this job belong to OpenCode, which the last step shows
    const next = (wait = false) => nextStep(repo, id, { startRun: inProcess, chat, size: small, wait });
    await help(instructionsIn(await next())[0]);
    await help(instructionsIn(await next())[0]);
    const asked = (await next()).join('\n');
    assert.match(asked, /waits for the person \(plan-review\)/);
    assert.match(asked, new RegExp(`run_in_background\\): npx ds-factory next ${id} --wait`));

    // A second command of the chat replaces the first, so a role is never given out twice.
    const first = next(true);
    await sleep(1200);
    let went: string[] | undefined;
    const second = next(true).then((lines) => (went = lines));
    assert.match((await first).join(), /nothing to do here/);

    await approveJob(repo, id, { via: 'terminal' });
    await sleep(2500);
    assert.equal(went, undefined, '"Approve only" starts nothing');
    inProcess(repo, id, '', () => undefined);
    const gone = await second;
    assert.equal(gone[0], 'The person approved the plan in a terminal.');
    const [designer] = instructionsIn(gone);
    assert.equal(await help(designer), 'designer');
    assert.equal(openRoles(path.join(jobDir(repo, id), 'logs')).every((r) => r.handedOut <= 1), true);
    assert.match((await next())[0], /design-review/);
  });
});

test('lead chat: after "Approve only" it hears that nothing was started, and its waiting never starts anything', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    chatMode(repo);
    const id = brief(repo, env);
    let runs = 0;
    const startRun: StartRun = (...args) => { runs++; inProcess(...args); };
    const next = (wait = false, waitMs?: number) => nextStep(repo, id, { startRun, chat: { harness: 'claude', id: 'c' }, size: small, wait, onlyMs: 1500, ...(waitMs ? { waitMs } : {}) });
    await help(instructionsIn(await next())[0]);
    await help(instructionsIn(await next())[0]);
    await next();
    const before = runs;
    const waiting = next(true);
    await sleep(300);
    await approveJob(repo, id, { via: 'dashboard' });
    const said = (await waiting).join('\n');
    assert.match(said, /^The person approved the plan in the dashboard\./);
    assert.match(said, /nothing was started/);
    assert.match(said, /Do not go on by yourself/);
    assert.match(said, new RegExp(`next ${id} --wait`));
    assert.match((await next(true, 2500)).join('\n'), /were not started/, 'it was said already, so it waits for the start');
    assert.equal(runs, before);
  });
});

test('lead chat: it hears what the person decided and why, once, and where the dashboard runs', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    chatMode(repo);
    const id = brief(repo, env);
    const next = () => nextStep(repo, id, { startRun: inProcess, chat: CHAT, size: small });
    const work = async () => help(instructionsIn(await next())[0]);
    await work();
    await work();
    assert.match((await next()).join('\n'), /shows it best: npx ds-factory dashboard\./);
    const dashboard = await startDashboard(repo, 0, { startRun: () => undefined });
    try {
      const post = (verb: string, body: object) => fetch(`http://127.0.0.1:${dashboard.port}/api/jobs/${id}/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ds-factory-token': dashboard.token }, body: JSON.stringify(body) });
      const asked = (await next()).join('\n');
      assert.match(asked, new RegExp(`shows it best: it is running at http://127\\.0\\.0\\.1:${dashboard.port}\\.`));
      assert.ok(!asked.includes(dashboard.token), 'an agent must not be able to decide');

      assert.equal((await post('request-changes', { message: 'More space.\nAnd a footer.' })).status, 200);
      const told = await next();
      assert.deepEqual(told.slice(0, 2), ['The person asked for changes to the plan in the dashboard.', 'Their note: "More space. And a footer."']);
      assert.doesNotMatch((await next()).join('\n'), /The person asked/, 'only once');
      await help(instructionsIn(told)[0]);
      await next();
      await requestChanges(repo, id, 'Shorter', undefined, 'chat');
      assert.doesNotMatch((await next()).join('\n'), /The person asked/, 'this chat ran the command itself');
      await work();
      await next();

      assert.equal((await post('reject', { message: 'No time' })).status, 200);
      const dropped = await next();
      assert.deepEqual(dropped.slice(0, 2), ['The person dropped the job in the dashboard.', 'Their note: "No time"']);
      assert.match(dropped.join('\n'), /is finished/);
    } finally {
      await dashboard.close();
    }
    assert.equal(await dashboardAddress(repo), undefined, 'closed');
    // A window that was closed hard leaves the note behind, and another program may have the port now.
    write(path.join(repo, '.ds-factory', 'jobs', '.dashboard.json'), JSON.stringify({ pid: process.pid, port: 9 }));
    assert.equal(await dashboardAddress(repo), undefined);
  });
});

test('lead chat: it hears why a role works again', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  await withRepo(async (repo, env) => {
    write(path.join(repo, 'check-own.mjs'), "import fs from 'node:fs';\nconst f = `${process.env.FAKE_FACTORY_DIR}/says.txt`;\nif (fs.existsSync(f)) { console.error(fs.readFileSync(f, 'utf8')); process.exit(1); }\n");
    chatMode(repo);
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const says = path.join(process.env.FAKE_FACTORY_DIR!, 'says.txt');
    write(says, 'Error: expected 3 prices, got 2');
    const answer = (req: AgentRequest, finding: string, pass: boolean): void => write(req.outputPath!, `## Summary\n- seen\n\n## Findings\n1. ${finding}\n\nVERDICT: ${pass ? 'PASS' : 'CHANGES'}\n`);
    let builds = 0;
    const work = agent({
      designer: (req, normal) => { normal(); fs.appendFileSync(req.outputPath!, `\nRun ${calls.length}\n`); },
      builder: (_req, normal) => { builds++; if (builds > 1) fs.rmSync(says, { force: true }); normal(); },
      'reviewer-design': (req) => (/critique/.test(req.outputPath!) ? answer(req, '**The gaps** of the menu are uneven', /critique-2/.test(req.outputPath!)) : answer(req, 'fine', true)),
      'reviewer-code': (req) => answer(req, 'The total is wrong in cart.ts', builds > 2),
    }, calls);
    const second: string[] = [];
    for (let i = 0; i < 40 && loadJob(repo, id).stage !== 'done'; i++) {
      const lines = await nextStep(repo, id, { startRun: inProcess, chat: CHAT, size: small });
      const todo = instructionsIn(lines);
      if (lines.some((l) => /waits for the person/.test(l))) await approveJob(repo, id);
      const first = lines.findIndex((l) => /(is|are) next\.$/.test(l));
      if (first >= 0 && lines[first + 1] !== '') second.push(`${lines[first]} ${lines[first + 1]}`);
      await Promise.all(todo.map((w) => help(w, work)));
    }
    assert.equal(loadJob(repo, id).stage, 'done', loadJob(repo, id).error);
    assert.equal(second.length, 3, second.join('\n'));
    assert.match(second[0], /designer is next\. The critic sent design T1 back \(1 of at most 2\): The gaps of the menu are uneven\. All remarks: \.ds-factory\/jobs\/.*critique-1\.md$/);
    assert.match(second[1], /builder is next\. Round 2 of 3\. The automatic check failed: .*expected 3 prices, got 2\. Details: \.ds-factory\/jobs\/.*\/round-1\/gate\.md$/);
    assert.match(second[2], /builder is next\. Round 3 of 3\. The reviewer-code asked for changes: The total is wrong in cart\.ts\. Details: \.ds-factory\/jobs\/.*review-code\.md$/);
  }, { critic: true, checks: ['node check-own.mjs'] });
});

test('lead chat: an OpenCode chat gets one message when the person starts the agents', async (t) => {
  const env = createTestEnv('ds-factory-lead-');
  const said: string[] = [];
  t.mock.method(console, 'log', (line: string) => said.push(line));
  delete process.env.DS_FACTORY_LED;
  try {
    const script = path.join(env.root, 'opencode.mjs');
    const got = path.join(env.root, 'got.jsonl');
    write(script, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)) + '\\n');`);
    const run = async (logDir: string, role: Role, command: string): Promise<void> => {
      writeLeadChat(logDir, { id: 'ses_1', at: Date.now(), full: false, opencode: command });
      const out = path.join(env.root, `${role}.md`);
      setTimeout(() => write(out, 'done'), 2500);
      await runSessionAgent({ role, prompt: 'p', cwd: env.root, harness: 'opencode', mode: 'session', command, extraArgs: [], modelId: '', timeoutMs: 20_000, logDir, outputPath: out, openChat: true, lead: { jobId: '0001-x', cwd: env.root, extraArgs: [] } }, async () => { throw new Error('no second window'); });
    };
    const logs = path.join(env.root, 'a', 'logs');
    await Promise.all([run(logs, 'reviewer-code', `node "${script}"`), run(logs, 'reviewer-design', `node "${script}"`)]);
    const sent = fs.readFileSync(got, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a[1] === 'session.prompt');
    assert.equal(sent.length, 1, 'one message for both reviewers');
    assert.deepEqual(sent[0].slice(0, 5), ['api', 'session.prompt', '--param', 'sessionID=ses_1', '--data']);
    assert.deepEqual(JSON.parse(sent[0][5]), { text: 'Job 0001-x goes on. Run "npx ds-factory next 0001-x" and do what it prints.', delivery: 'queue' });
    assert.match(said.join('\n'), /got a message and goes on/);
    await run(path.join(env.root, 'b', 'logs'), 'planner', 'node no-such-file.mjs');
    assert.match(said.join('\n'), /write "go on" there/, 'the person helps when the message did not arrive');
  } finally {
    env.cleanup();
  }
});

test('lead chat: a run that the person starts opens one chat, and a known chat only has to go on', async (t) => {
  const env = createTestEnv('ds-factory-lead-');
  const said: string[] = [];
  t.mock.method(console, 'log', (line: string) => said.push(line));
  try {
    const windows: AgentRequest[] = [];
    const run = async (logDir: string, role: Role): Promise<void> => {
      const out = path.join(env.root, `${role}.md`);
      fs.rmSync(out, { force: true });
      setTimeout(() => write(out, '## Summary\n- done\n'), 300);
      const req: AgentRequest = { role, prompt: 'p', cwd: path.join(env.root, 'wt'), harness: 'claude-code', mode: 'session', command: 'claude', extraArgs: ['--settings', 'lock'], modelId: '', timeoutMs: 20_000, logDir, outputPath: out, openChat: true, lead: { jobId: '0001-x', cwd: env.root, extraArgs: [] } };
      await runSessionAgent(req, async (r) => { windows.push(r); return true; });
    };
    const first = path.join(env.root, 'a', 'logs');
    await Promise.all([run(first, 'reviewer-code'), run(first, 'reviewer-design')]);
    assert.equal(windows.length, 1, 'both reviewers share the chat');
    assert.deepEqual([windows[0].cwd, windows[0].extraArgs, windows[0].firstMessage], [env.root, [], 'Run "npx ds-factory next 0001-x" and do what it prints.']);
    const second = path.join(env.root, 'b', 'logs');
    writeLeadChat(second, { id: 'c', at: Date.now(), full: false });
    await run(second, 'planner');
    assert.equal(windows.length, 1);
    assert.match(said.join('\n'), /write "go on" there/);
  } finally {
    env.cleanup();
  }
});

test('lead chat: the dashboard knows when no chat has picked up the work', () => {
  const env = createTestEnv('ds-factory-lead-');
  try {
    const role = { role: 'planner', harness: 'opencode', instruction: 'i.md', outputBefore: 0, startedAt: Date.now() - 60_000, handedOut: 0 };
    assert.equal(waitsForChat(env.root, '0001-x'), undefined);
    writeOpenRole(env.root, role);
    assert.deepEqual(waitsForChat(env.root, '0001-x'), { message: 'Run "npx ds-factory next 0001-x" and do what it prints.', goOn: false });
    writeLeadChat(env.root, { at: Date.now(), full: false });
    assert.equal(waitsForChat(env.root, '0001-x')?.goOn, true);
    writeLeadChat(env.root, { at: Date.now(), full: true });
    assert.deepEqual(waitsForChat(env.root, '0001-x'), { message: 'Read docs/handoff-current.md. Then run "npx ds-factory next 0001-x" and do what it prints.', goOn: false, full: true });
    writeOpenRole(env.root, { ...role, startedAt: Date.now() - 30_000, called: true });
    assert.equal(waitsForChat(env.root, '0001-x'), undefined, 'the chat got a message and has a moment to start');
    writeOpenRole(env.root, { ...role, handedOut: 1 });
    assert.equal(waitsForChat(env.root, '0001-x'), undefined);
  } finally {
    env.cleanup();
  }
});

/** One line of a Claude Code chat for each step. */
const step = (tokens: number, over: object = {}): object => ({ type: 'assistant', message: { usage: { input_tokens: 2, cache_read_input_tokens: tokens - 2 }, content: [] }, ...over });
const jsonl = (lines: object[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

function claudeHome(t: { after: (fn: () => void) => void }, root: string): string {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  });
  return path.join(root, 'projects', 'E--my-project');
}

test('Claude Code: the size of a chat leaves out its helpers', (t) => {
  const env = createTestEnv('ds-factory-lead-');
  try {
    const dir = claudeHome(t, env.root);
    write(path.join(dir, 'c1.jsonl'), jsonl([{ type: 'user' }, step(80_000), step(95_000), step(500_000, { isSidechain: true })]) + '{"broken');
    assert.deepEqual(claudeChatSize('c1'), { start: 80_000, now: 95_000, window: 200_000 });
    const models = { 'claude-opus-5-6': 1_000_000, 'claude-fable-5-2': 1_000_000, 'claude-haiku-4-5-20251001': 200_000 };
    for (const [model, window] of Object.entries(models)) assert.equal(claudeWindow(model), window, model);
    assert.equal(claudeChatSize('other'), undefined);
    assert.deepEqual(currentChat({ CLAUDE_CODE_SESSION_ID: 'c1' }), { harness: 'claude', id: 'c1' });
    assert.deepEqual(currentChat({ OPENCODE_SESSION_ID: 'o1' }), { harness: 'opencode', id: 'o1' });
    assert.equal(currentChat({}), undefined);
  } finally {
    env.cleanup();
  }
});

test('Claude Code: a design gets the pictures that its helper exported', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const env = createTestEnv('ds-factory-lead-');
  try {
    const dir = claudeHome(t, env.root);
    const exported = (shapeId: string, id: string, at: number): object[] => [
      { timestamp: new Date(at).toISOString(), message: { content: [{ type: 'tool_use', id, name: 'mcp__penpot__export_shape', input: { shapeId } }] } },
      { timestamp: new Date(at).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'image', source: { type: 'base64', data: PNG.toString('base64') } }] }] } },
    ];
    const now = Date.now();
    const told = { type: 'user', message: { content: 'Read E:\\x\\logs\\session-designer-1.md and follow it exactly.' } };
    write(path.join(dir, 'c1', 'subagents', 'agent-1.jsonl'), jsonl([told, ...exported('old-board', 'a', now - 60_000), ...exported('board-2', 'b', now + 20), ...exported('board-1', 'c', now + 10)]));
    write(path.join(dir, 'c2.jsonl'), jsonl(exported('from-another-chat', 'd', now + 5)));
    const pictures = claudePictures(path.join('/any', 'session-designer-1.md'), now - 1000);
    assert.deepEqual(pictures.map((p) => p.shape), ['board-1', 'board-2']);
    assert.deepEqual(pictures[0].data, PNG);

    // The same through a whole role.
    const out = path.join(env.root, 'design', 'T1', 'notes.md');
    setTimeout(() => {
      const instruction = fs.readdirSync(env.root).find((f) => f.startsWith('session-designer-'))!;
      write(path.join(dir, 'c3', 'subagents', 'agent-2.jsonl'), jsonl([{ message: { content: instruction } }, ...exported('board-3', 'e', Date.now())]));
      write(out, NOTES);
    }, 500);
    const res = await runSessionAgent({ role: 'designer', prompt: 'p', cwd: env.root, harness: 'claude-code', mode: 'session', command: 'claude', extraArgs: [], modelId: '', timeoutMs: 20_000, logDir: env.root, outputPath: out, lead: { jobId: '0001-x', cwd: env.root, extraArgs: [], progress: path.join(env.root, 'progress-T1.md') } });
    assert.deepEqual(res.report?.pictures.map((p) => p.shape), ['board-3']);
    const instruction = fs.readFileSync(path.join(env.root, fs.readdirSync(env.root).find((f) => f.startsWith('session-designer-'))!), 'utf8');
    assert.match(instruction, /progress-T1\.md/);
    assert.match(instruction, /Not finished/);
  } finally {
    env.cleanup();
  }
});

test('Claude Code: the tokens of a role are those of its helpers, each answer once', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const env = createTestEnv('ds-factory-lead-');
  try {
    const dir = claudeHome(t, env.root);
    const answer = (id: string, read: number): object => ({ isSidechain: true, message: { id, usage: { input_tokens: 1, output_tokens: 9, cache_read_input_tokens: read, cache_creation_input_tokens: 90 }, content: [] } });
    const told = (name: string): object => ({ type: 'user', message: { content: `Read ${name} and follow it exactly.` } });
    const since = Date.now() - 1000;
    write(path.join(dir, 'c1.jsonl'), jsonl([told('session-builder-1.md'), answer('lead', 500_000)]));
    write(path.join(dir, 'c1', 'subagents', 'agent-1.jsonl'), jsonl([told('session-builder-1.md'), answer('m1', 900), answer('m1', 900), answer('m2', 1900)]));
    write(path.join(dir, 'c1', 'subagents', 'agent-2.jsonl'), jsonl([told('session-builder-1.md'), answer('m3', 0)]));
    write(path.join(dir, 'c9.jsonl'), jsonl([told('something-else.md'), answer('m9', 900_000), told('session-builder-1.md'), answer('m10', 900_000)]));
    write(path.join(dir, 'c1', 'subagents', 'agent-3.jsonl'), jsonl([told('session-planner-1.md'), answer('m4', 70_000)]));
    assert.equal(claudeChatTokens('/any/session-builder-1.md', since, true), 1000 + 2000 + 100);
    assert.equal(claudeChatTokens('/any/session-builder-1.md', since, false), 500_100, 'a chat of its own for the role');
    assert.equal(claudeChatTokens('/any/session-approver-1.md', since, true), undefined);

    // The same through a whole role.
    const out = path.join(env.root, 'spec.md');
    setTimeout(() => {
      const instruction = fs.readdirSync(env.root).find((f) => f.startsWith('session-spec-writer-'))!;
      write(path.join(dir, 'c2', 'subagents', 'agent-4.jsonl'), jsonl([told(instruction), answer('m5', 4900)]));
      write(out, 'spec');
    }, 500);
    const res = await runSessionAgent({ role: 'spec-writer', prompt: 'p', cwd: env.root, harness: 'claude-code', mode: 'session', command: 'claude', extraArgs: [], modelId: '', timeoutMs: 20_000, logDir: env.root, outputPath: out, lead: { jobId: '0001-x', cwd: env.root, extraArgs: [] } });
    assert.deepEqual(res.usage, { tokens: 5000 });
  } finally {
    env.cleanup();
  }
});

test('OpenCode: the tokens of a role are those of its helpers', async () => {
  const env = createTestEnv('ds-factory-lead-');
  try {
    const now = Date.now();
    const session = (id: string, updated: number, input: number): object => ({ id, cost: 0.01, tokens: { input, output: 10, reasoning: 5, cache: { read: 1000, write: 0 } }, time: { updated } });
    const script = path.join(env.root, 'opencode.mjs');
    write(script, `const args = process.argv.slice(2).join(' ');
const say = (x) => console.log(JSON.stringify(x));
if (args.includes('session.list') && args.includes('parentID=lead')) say({ data: ${JSON.stringify([session('a', now + 5, 100), session('b', now + 9, 200), session('other', now + 9, 7000), session('later', now + 9, 8000), session('old', now - 60_000, 9000)])} });
else if (/session export (a|b)$/.test(args)) say({ messages: [{ type: 'agent-switched' }, { type: 'user', text: 'Read session-builder-1.md and follow it exactly.' }, { type: 'assistant' }] });
else if (args === 'session export other') say({ messages: [{ type: 'user', text: 'Read session-planner-1.md and follow it exactly.' }, { type: 'assistant' }] });
else if (args === 'session export later') say({ messages: [{ type: 'user', text: 'Start ds-factory' }, { type: 'assistant', text: 'session-builder-1.md' }] });
else process.exit(1);
`);
    const req: AgentRequest = { role: 'builder', prompt: 'p', cwd: env.root, harness: 'opencode', command: `node "${script}"`, extraArgs: [], modelId: 'm', timeoutMs: 20_000, logDir: env.root };
    assert.deepEqual(await opencodeChatUsage(req, '/any/session-builder-1.md', now, 'lead'), { tokens: 1115 + 1215, costUsd: 0.02 });
    assert.equal(await opencodeChatUsage(req, '/any/session-approver-1.md', now, 'lead'), undefined);
  } finally {
    env.cleanup();
  }
});

test('OpenCode: size of the chat, and pictures from its helpers', async () => {
  const env = createTestEnv('ds-factory-lead-');
  try {
    const now = Date.now();
    const message = (input: number, read: number) => ({ type: 'assistant', tokens: { input, cache: { read, write: 0 } } });
    const chat = { messages: [{ content: [{ type: 'tool', state: { input: { shapeId: 'board-1' }, content: [{ type: 'file', uri: `data:image/png;base64,${PNG.toString('base64')}` }] } }] }] };
    const script = path.join(env.root, 'opencode.mjs');
    write(script, `const args = process.argv.slice(2).join(' ');
const say = (x) => console.log(JSON.stringify(x));
if (args.includes('session.message.list')) say({ data: args.includes('order=asc') ? [${JSON.stringify(message(9000, 1000))}] : [{ type: 'assistant' }, ${JSON.stringify(message(500, 84500))}] });
else if (args.includes('parentID=lead')) say({ data: [{ id: 'old', time: { updated: ${now - 60_000} } }, { id: 'helper', time: { updated: ${now + 5} } }] });
else if (args.includes('session.get')) say({ data: { id: 'lead', agent: 'build', model: { providerID: 'p', id: 'm1' } } });
else if (args.includes('model.list')) say({ data: [{ providerID: 'p', id: 'm1', limit: { context: 400000 } }] });
else if (args === 'session export helper') say(${JSON.stringify(chat)});
else process.exit(1);
`);
    const command = `node "${script}"`;
    assert.deepEqual(await opencodeChatSize(command, 'lead', env.root), { start: 10_000, now: 85_000, window: 400_000 });
    const req: AgentRequest = { role: 'designer', prompt: 'p', cwd: env.root, harness: 'opencode', command, extraArgs: [], modelId: 'm', timeoutMs: 20_000, logDir: env.root };
    assert.deepEqual((await picturesFromChat(req, now, 'lead'))?.pictures.map((p) => p.shape), ['board-1']);
    assert.equal(await picturesFromChat(req, now, 'nobody'), undefined);
  } finally {
    env.cleanup();
  }
});

test('config: the limit of a chat', async () => {
  await withRepo(async (repo) => {
    chatMode(repo);
    assert.equal(resolveRole(loadConfig(repo), 'planner').chatLimit, undefined);
    assert.deepEqual([chatLimit(undefined), chatLimit(undefined, 1_000_000), chatLimit('50%', 1_000_000), chatLimit(150_000, 1_000_000)], [80_000, 200_000, 500_000, 150_000]);
  });
  await withRepo(async (repo) => {
    chatMode(repo, '{ limit: 50% }');
    assert.equal(resolveRole(loadConfig(repo), 'planner').chatLimit, '50%');
  });
  for (const limit of ['95%', '5%', 'much']) {
    await withRepo(async (repo) => {
      chatMode(repo, `{ limit: "${limit}" }`);
      assert.throws(() => loadConfig(repo), /session\.limit/, limit);
    });
  }
  await withRepo(async (repo) => {
    chatMode(repo, '{ limit: 150000 }');
    assert.equal(resolveRole(loadConfig(repo), 'planner').chatLimit, 150_000);
  });
  await withRepo(async (repo) => {
    chatMode(repo, '{ limit: 5 }');
    assert.throws(() => loadConfig(repo), /session\.limit/);
  });
});
