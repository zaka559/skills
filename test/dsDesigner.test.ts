// Jobs that design real HTML pages with ds-designer. The command itself is a fake: test/fixtures/fake-ds-designer.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agent, brief, drive, NOTES, TASK, withRepo, write, type Script } from './agent.js';
import { commitAll, createTestEnv, FIXTURES_DIR, type TestEnv } from './helpers.js';
import { openBrowser } from './browser.js';
import { promptSnapshot } from './promptSnapshot.js';
import { approveJob, replyJob, requestChanges, retryJob } from '../src/commands/actions.js';
import { runCli } from '../src/cli.js';
import { runDoctor } from '../src/commands/doctor.js';
import { verifyDesignApprovals } from '../src/core/approvals.js';
import { parsePlan } from '../src/core/contracts.js';
import { dsDesignerProblem, serveDesign } from '../src/core/dsDesigner.js';
import { hashFileMap, hashTaskDir, sha256File } from '../src/core/hash.js';
import { jobDir, loadJob } from '../src/core/jobs.js';
import { runFactory } from '../src/core/engine.js';
import { outsideScope } from '../src/core/scope.js';
import { stageHint } from '../src/core/stageHint.js';
import { startDashboard } from '../src/dashboard/server.js';
import { takeMoments, type MomentTaker } from '../src/quality/motion.js';
import { narrowProblems } from '../src/quality/narrow.js';
import { buildPrompt } from '../src/prompts.js';
import type { AgentRequest, PlanTask } from '../src/core/types.js';

const TASKS: PlanTask[] = [
  { ...TASK, tool: 'ds-designer', pages: [{ file: 'home.html', title: 'Home', sizes: ['desktop', 'phone'] }, { file: 'menu.html', title: 'Menu', sizes: ['phone'] }] },
  { ...TASK, id: 'T2', title: 'Pricing', tool: 'ds-designer', app_routes: ['/pricing'], pages: [{ file: 'pricing.html', title: 'Pricing', sizes: ['desktop'] }] },
];
const planOf = (tasks: unknown[], extra: object = {}): string => `## Summary\n- plan\n\n\`\`\`json\n${JSON.stringify({ tasks, icons: 'lucide', ...extra })}\n\`\`\`\n`;
const DIRECTIONS = `${NOTES}\n## A: Night run\nThe figure fills the right half.\n\n## B: Field notes\nType leads.\n\n## C: Trail map\nThe map leads.\n`;
const folderOf = (req: AgentRequest): string => path.dirname(req.outputPath!);

/** A designer that writes every page of its task. `pages` gets the number of its run and returns what is in the first page. */
const designer = (pages: (run: number) => string = () => ''): NonNullable<Script['designer']> => {
  let run = 0;
  return (req) => {
    const dir = folderOf(req);
    if (req.taskId === 'directions') {
      for (const id of ['A', 'B', 'C']) write(path.join(dir, `${id}.html`), `<h1>${id}</h1>`);
      return write(req.outputPath!, DIRECTIONS);
    }
    const task = TASKS.find((t) => t.id === req.taskId)!;
    const text = pages(++run);
    task.pages!.forEach((page, i) => write(path.join(dir, page.file), `<h1>${page.title}</h1>\n${i === 0 ? text : ''}`));
    write(path.join(dir, task.id === 'T1' ? 'tokens.css' : 'components.css'), ':root { --brand: #063; }');
    write(req.outputPath!, `${NOTES}\nRun ${run}\n`);
  };
};
const script = (own: Script = {}): Script => ({ planner: (req) => write(req.outputPath!, planOf(TASKS)), designer: designer(), ...own });
const withPages = (fn: (repo: string, env: TestEnv) => Promise<void>, opts: Parameters<typeof withRepo>[1] = {}): Promise<void> =>
  withRepo((repo, env) => {
    const file = path.join(repo, '.ds-factory', 'config.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('tool: "pen.dev"', 'tool: "ds-designer"').replace('design:\n', `${opts.dev ? '' : '  dev: false\n'}design:\n`));
    commitAll(repo, 'chore: design with ds-designer');
    return fn(repo, env);
  }, opts);
const files = (dir: string): string[] => fs.readdirSync(dir).sort();

test('instructions of the other design tools are the same as before ds-designer', () => {
  for (const [file, tool] of [['penpot', 'Penpot'], ['pencil', 'Pencil (pen.dev)']]) {
    const before = fs.readFileSync(path.join(FIXTURES_DIR, `prompts-${file}.txt`), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(promptSnapshot(tool), before, tool);
  }
});

test('version: missing, old and incomplete installations are named', () => {
  for (const version of ['0.6.1', '0.6.2', '0.10.0', '1.0.0']) assert.equal(dsDesignerProblem({ version, missing: [] }), undefined, version);
  for (const version of ['0.6.0', '0.5.9']) assert.match(dsDesignerProblem({ version, missing: [] })!, /too old.*npm install -g/, version);
  assert.match(dsDesignerProblem({ missing: [] })!, /not found.*npm install -g/);
  assert.match(dsDesignerProblem({ version: '0.6.1', missing: ['No browser was found.'] })!, /No browser was found/);
});

test('plan: each task names its pages, and plans for other tools need none', () => {
  assert.deepEqual(parsePlan(planOf(TASKS), true).map((t) => t.pages), TASKS.map((t) => t.pages));
  const bad = (pages: unknown, error: RegExp): void => assert.throws(() => parsePlan(planOf([{ ...TASK, pages }]), true), error);
  const page = { file: 'home.html', title: 'Home', sizes: ['desktop'] };
  bad(undefined, /missing pages/);
  bad([], /missing pages/);
  for (const file of ['../home.html', 'Home.html', 'home', 'a/b.html', 'a b.html', 'con:x.html']) bad([{ ...page, file }], /invalid page file/);
  bad([{ ...page, title: '' }], /missing title/);
  for (const sizes of [undefined, [], ['tablet'], ['phone', 'phone']]) bad([{ ...page, sizes }], /needs "sizes"/);
  bad([page, page], /twice/);
  assert.equal(parsePlan(planOf([{ ...TASK, pages: 'nonsense' }]))[0].pages, undefined);
});

test('plan: one page belongs to one task', () => {
  const plan = (second: object): (() => unknown) => () => parsePlan(planOf([TASKS[0], { ...TASKS[1], ...second }]), true);
  assert.doesNotThrow(plan({}));
  assert.throws(plan({ app_routes: TASK.app_routes }), /tasks T1 and T2 both have the route "\/".*One page belongs to one task/);
  assert.throws(plan({ pages: [{ file: 'home.html', title: 'Home, part 2', sizes: ['phone'] }] }), /tasks T1 and T2 both have the page home\.html/);
  assert.doesNotThrow(plan({ app_routes: [] }), 'screens without an address of their own');
  // Another design tool has one drawing for all tasks, so there a page can be split.
  assert.equal(parsePlan(planOf([TASK, { ...TASK, id: 'T2' }])).length, 2);
});

test('scope: "!" takes files out of a folder again', () => {
  const allowed = ['design/T1/**', '!design/T1/feedback-*.md'];
  assert.deepEqual(outsideScope(['design/T1/a/b.css', 'design/T1/feedback-2.md', 'design/T2/x.html'], allowed), ['design/T1/feedback-2.md', 'design/T2/x.html']);
});

test('hash: with pages every design file counts, and without pages old approvals stay valid', () => {
  const env = createTestEnv('ds-factory-hash-');
  try {
    const dir = path.join(env.root, 'T1');
    const put = (rel: string, text: string): string => {
      write(path.join(dir, rel), text);
      return hashTaskDir(dir).hash;
    };
    put('notes.md', 'n');
    const old = put('previews/a.png', 'p');
    // How versions up to 0.6.0 calculated it.
    assert.equal(old, hashFileMap({ 'notes.md': sha256File(path.join(dir, 'notes.md')), 'previews/a.png': sha256File(path.join(dir, 'previews', 'a.png')) }));
    assert.equal(put('board.pen', 'x'), old);

    const html = put('home.html', '<h1>1</h1>');
    assert.notEqual(html, old, 'a page that is added later is a change');
    for (const own of ['approval.json', 'feedback-1.md', 'critique-2.md', '.check/home-1.png']) assert.equal(put(own, 'x'), html, own);
    let last = html;
    for (const rel of ['tokens.css', 'assets/icons.svg', 'effects/hero.js', 'sub/critique-1.md', 'home.html']) {
      const next = put(rel, 'changed');
      assert.notEqual(next, last, rel);
      last = next;
    }
  } finally {
    env.cleanup();
  }
});

test('job: three rough pages, a pick, pages for each task, and an approval of every file', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(script({
      intake: (req) => write(req.outputPath!, '## Summary\n- ok\n\n```json\n{"decision":"ACCEPT","risk":"low","surfaces":["ui"],"scope":"s","design_kind":"new"}\n```\n'),
    }), calls);
    const id = brief(repo, env);
    const dir = jobDir(repo, id), design = path.join(dir, 'design');
    const prompt = (): string => calls.at(-1)!.prompt;
    const json = (rel: string): unknown => JSON.parse(fs.readFileSync(path.join(design, rel), 'utf8'));

    assert.equal((await drive(repo, id, run)).stage, 'plan-review');
    assert.match(prompt(), /"pages": \[/);
    assert.match(prompt(), /Never split a page over tasks/);
    assert.doesNotMatch(prompt(), /3-6 tasks|foundation\/shell|define the design phases/);
    assert.doesNotMatch(prompt(), /a design tool cannot draw/);
    await approveJob(repo, id);

    assert.equal((await drive(repo, id, run)).stage, 'direction-review');
    assert.deepEqual(json('directions/design.json'), { version: 1, pages: ['A', 'B', 'C'].map((d) => ({ file: `${d}.html`, title: `Direction ${d}`, sizes: ['desktop'], rough: true })) });
    assert.deepEqual(files(path.join(design, 'directions', 'previews')), ['A.png', 'B.png', 'C.png']);
    assert.match(prompt(), /ds-designer guide --rough/);
    assert.doesNotMatch(prompt(), /Large pages in parts/, 'rough pages are small');
    assert.equal(calls.at(-1)!.picturesLater, true);
    await approveJob(repo, id, { pick: 'B' });

    assert.equal((await drive(repo, id, run)).stage, 'design-review');
    assert.deepEqual(json('design.json'), {
      version: 1,
      styles: 'T1',
      icons: 'lucide',
      pages: [
        { file: 'T1/home.html', title: 'Home', sizes: ['desktop', 'phone'] },
        { file: 'T1/menu.html', title: 'Menu', sizes: ['phone'] },
        { file: 'T2/pricing.html', title: 'Pricing', sizes: ['desktop'] },
      ],
    });
    assert.deepEqual(files(path.join(design, 'T1', 'previews')), ['home-desktop-1.png', 'home-phone-1.png', 'menu-phone-1.png']);
    assert.match(prompt(), /the page is B\.html/);
    assert.match(prompt(), /Large pages in parts[\s\S]*two or three sections at a time/);
    assert.match(prompt(), /Put tokens\.css and components\.css into your folder/);
    assert.doesNotMatch(prompt(), /Do not use SVG or HTML previews|MCP server|export_shape/);
    await approveJob(repo, id);

    assert.equal((await drive(repo, id, run)).stage, 'design-review');
    assert.match(prompt(), /\.\.\/T1\/tokens\.css/);
    await approveJob(repo, id);
    assert.equal(verifyDesignApprovals(dir, loadJob(repo, id)).ok, true);

    fs.appendFileSync(path.join(design, 'T1', 'tokens.css'), ' ');
    const stopped = await drive(repo, id, run);
    assert.equal(stopped.reason, 'approval-invalid');
    assert.match(stopped.error!, /design\/T1 files changed since approval/);
  }, { directions: true });
});

test('taste: intake asks once, the planner gets the answer, and the designer gets it only from the plan', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const intake = (block: object) => (req: AgentRequest): void => write(req.outputPath!, `## Summary\n- ok\n\n\`\`\`json\n${JSON.stringify({ risk: 'low', surfaces: ['ui'], scope: 's', design_kind: 'new', ...block })}\n\`\`\`\n`);
    const id = brief(repo, env);
    const last = (role: string): string => calls.filter((c) => c.role === role).at(-1)!.prompt;

    assert.equal((await drive(repo, id, agent(script({ intake: intake({ decision: 'NEEDS-INFO', questions: ['Which mood?'] }) }), calls))).stage, 'needs-info');
    assert.match(last('intake'), /Taste rule:[\s\S]*What should it not look like\?/);

    await replyJob(repo, id, 'Warm like a bakery, never neon');
    const planner = (req: AgentRequest): void => write(req.outputPath!, planOf(TASKS).replace('\n\n', '\n\n## Taste\n- "Warm like a bakery"\n\n'));
    const run = agent(script({ intake: intake({ decision: 'ACCEPT' }), planner }), calls);
    assert.equal((await drive(repo, id, run)).stage, 'plan-review');
    assert.doesNotMatch(last('intake'), /Taste rule:/, 'it asks only once');
    assert.match(last('planner'), /Answers of the person[\s\S]*never neon[\s\S]*## Taste/);

    await approveJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'design-review');
    assert.match(last('designer'), /"Warm like a bakery"/);
    assert.doesNotMatch(last('designer'), /never neon/, 'the planner decides what the designer gets');
  });
});

test('builder and spec writer get the files of the pages', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(script(), calls);
    const id = brief(repo, env);
    await drive(repo, id, run);
    for (let i = 0; i < 3; i++) {
      await approveJob(repo, id);
      await drive(repo, id, run);
    }
    assert.equal(loadJob(repo, id).stage, 'done');
    for (const role of ['spec-writer', 'builder']) {
      const { prompt } = calls.find((c) => c.role === role)!;
      assert.match(prompt, /### The approved pages/, role);
      for (const file of ['tokens.css', 'home.html', 'pricing.html']) assert.ok(prompt.includes(file), `${role} ${file}`);
    }
  });
});

test('check: a mistake goes back to the designer, and a hint goes to the critic', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(script({ designer: designer((n) => (n === 1 ? 'PROBLEM: the page is 12 px too wide' : 'HINT: the headline may be too small')) }), calls);
    const id = brief(repo, env);
    await drive(repo, id, run);
    await approveJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'design-review');
    const designers = calls.filter((c) => c.role === 'designer');
    assert.equal(designers.length, 2);
    assert.match(designers[1].prompt, /T1\/home\.html, phone: the page is 12 px too wide/);
    assert.match(designers[1].prompt, /correct them in place/);
    const critic = calls.find((c) => /critique-1\.md$/.test(c.outputPath!))!;
    assert.match(critic.prompt, /T1\/home\.html, phone: the headline may be too small/);

    // A change that the person asks for starts from the pages that are there.
    await requestChanges(repo, id, 'Larger headline');
    await drive(repo, id, run);
    assert.match(calls.filter((c) => c.role === 'designer').at(-1)!.prompt, /Larger headline/);
  }, { critic: true });
});

test('movement: the critic gets pictures of moments, and the person hears what nobody could check', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const effect = { where: 'Behind the headline', looks: 'Blue bands', moves: 'The light glides from top left to bottom right', still: 'One moment' };
  const taken: Record<string, MomentTaker> = {
    pictures: (_dir, _task, out) => { const f = ['home-0s.png', 'home-8s.png'].map((n) => path.join(out, n)); f.forEach((file) => write(file, 'x')); return Promise.resolve(f); },
    still: () => Promise.resolve([]),
    unseen: () => Promise.reject(new Error('no browser')),
  };
  const expected: Record<string, [RegExp, RegExp]> = {
    pictures: [/### The movement[\s\S]*motion.T1.home-0s\.png[\s\S]*home-8s\.png[\s\S]*glides from top left[\s\S]*Judge what moves, in which direction/, /critic saw the movement only in pictures of single moments\. Watch it in the live page/],
    still: [/nothing moved\. That is a finding when/, /nothing moves in these pages/],
    unseen: [/say in the summary that nobody has checked the movement/, /Nobody has checked the movement\. Watch it in the live page/],
  };
  await withPages(async (repo, env) => {
    for (const [movement, takeMoments] of Object.entries(taken)) {
      const calls: AgentRequest[] = [];
      const runAgent = agent(script({ planner: (req) => write(req.outputPath!, planOf(TASKS, { effect })) }), calls);
      const id = brief(repo, env);
      await drive(repo, id, runAgent);
      await approveJob(repo, id);
      await runFactory(repo, { jobQuery: id, deps: { runAgent, takeMoments } });
      const job = loadJob(repo, id);
      assert.deepEqual([job.stage, job.critic?.movement], ['design-review', movement], job.error);
      assert.match(calls.find((c) => /critique-1\.md$/.test(c.outputPath!))!.prompt, expected[movement][0]);
      assert.match(calls.find((c) => c.role === 'designer')!.prompt, /See the movement with `node ".*cli\.js" moments ".*" T1`/);
      assert.match(stageHint(job).join('\n'), expected[movement][1]);
      job.critic = { ...job.critic!, passed: false, sent: 2 };
      if (movement === 'pictures') assert.match(stageHint(job).join('\n'), /Nobody has checked the movement/, 'the last corrections were not seen');
    }
  }, { critic: true });
});

test('movement: pictures of given moments of a real page', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser');
  await browser.close();
  const page = (moves: string): string => `<!doctype html><!-- REAL --><style>body { margin: 0; height: 3000px } i { position: absolute; top: 2000px; left: 0; width: 90px; height: 90px; background: #06f; ${moves} } @keyframes go { to { left: 900px } }</style><i></i>`;
  await withPages(async (repo) => {
    const dir = path.join(repo, 'job'), out = path.join(dir, 'logs', 'motion', 'T1');
    const take = (html: string): Promise<string[]> => {
      write(path.join(dir, 'design', 'T1', 'home.html'), html);
      return takeMoments(dir, { ...TASKS[0], pages: TASKS[0].pages!.slice(0, 1) }, out);
    };
    const files = await take(page('animation: go 10s linear infinite'));
    assert.deepEqual(files.map((f) => path.basename(f)), ['home-0s.png', 'home-1s.png', 'home-2s.png', 'home-4s.png', 'home-8s.png']);
    const pictures = files.map((f) => fs.readFileSync(f).toString('base64'));
    assert.equal(new Set(pictures).size, 5, 'it is scrolled to, and each moment is another picture');
    assert.deepEqual(await take(page('animation: go 10s linear infinite')).then((again) => again.map((f) => fs.readFileSync(f).toString('base64'))), pictures, 'the moments are exact');
    write(path.join(dir, 'plan.md'), planOf([{ ...TASKS[0], pages: TASKS[0].pages!.slice(0, 1) }]));
    const out1: string[] = [];
    write(path.join(dir, 'design', 'T1', 'home.html'), page('animation: go 10s linear infinite'));
    assert.equal(await runCli(['moments', dir, 'T1'], { out: (l) => out1.push(l), err: (l) => out1.push(l) }), 0);
    assert.deepEqual(out1, files, 'the designer sees the same pictures');
    assert.equal(await runCli(['moments', dir, 'T9'], { out: () => undefined, err: (l) => out1.push(l) }), 1);
    assert.match(out1.at(-1)!, /no task T9/);
    assert.deepEqual(await take(page('')), []);
    assert.equal(fs.existsSync(out), false, 'no old pictures stay');
    // This one runs by its own clock, so a picture could not say which moment it shows.
    await assert.rejects(take(`${page('')}<canvas></canvas><script>setInterval(() => (document.querySelector('canvas').style.marginLeft = performance.now() / 20 + 'px'), 5); document.querySelector('canvas').style.background = 'red'</script>`), /does not follow/);
  });
});

test('corrections: the designer reads only what the findings need', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(script({ 'reviewer-design': (req) => write(req.outputPath!, `## Summary\n- x\n\n## Findings\n1. Uneven gaps\n\nVERDICT: ${/critique-1/.test(req.outputPath!) ? 'CHANGES' : 'PASS'}\n`) }), calls);
    const id = brief(repo, env);
    await drive(repo, id, run);
    await approveJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'design-review');
    const [first, correction] = calls.filter((c) => c.role === 'designer').map((c) => c.prompt);
    assert.match(first, /First run `ds-designer guide[\s\S]*Open each file that fits this task once/);
    assert.match(first, /Write no scripts that open the pages in a browser/);
    assert.doesNotMatch(first, /moments/, 'this plan has no effect');
    assert.doesNotMatch(first, /A correction is a small job/);
    assert.match(correction, /Uneven gaps[\s\S]*A correction is a small job[\s\S]*try at most twice/);
    assert.doesNotMatch(correction, /First run `|Open each file that fits/);
  }, { critic: true });
});

test('check: after two corrections the job stops for the person, and a retry goes on', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(script({ designer: designer((n) => (n <= 3 ? `PROBLEM: mistake ${n}` : '')) }), calls);
    const id = brief(repo, env);
    await drive(repo, id, run);
    await approveJob(repo, id);
    const stopped = await drive(repo, id, run);
    assert.deepEqual([stopped.stage, stopped.reason, stopped.resumeStage], ['needs-human', 'page-problems', 'design']);
    assert.match(stopped.error!, /mistake 3/);
    assert.equal(calls.filter((c) => c.role === 'designer').length, 3);
    await retryJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'design-review');
  });
});

test('check: a tool that cannot work stops the job at once and does not blame the designer', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(script({ designer: designer(() => 'CRASH') }), calls);
    const id = brief(repo, env);
    await drive(repo, id, run);
    await approveJob(repo, id);
    const stopped = await drive(repo, id, run);
    assert.deepEqual([stopped.stage, stopped.reason, stopped.resumeStage], ['needs-human', 'ds-designer', 'design']);
    assert.match(stopped.error!, /No browser was found/);
    assert.equal(calls.filter((c) => c.role === 'designer').length, 1);
  });
});

test('missing or old ds-designer: the job stops before an agent plans, and doctor says why', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(script(), calls);
    const id = brief(repo, env);
    const tool = (): { status: string; detail: string } => runDoctor(repo).checks.find((c) => c.name === 'design-tool')!;
    env.updateControl({ dsDesigner: { version: '0.6.0' } });
    const stopped = await drive(repo, id, run);
    assert.deepEqual([stopped.stage, stopped.reason, stopped.resumeStage], ['needs-human', 'ds-designer', 'plan']);
    assert.match(stopped.error!, /0\.6\.0 is too old/);
    assert.deepEqual(calls.map((c) => c.role), ['intake']);
    assert.equal(tool().status, 'warn');
    env.updateControl({ dsDesigner: { absent: true } });
    assert.match(tool().detail, /was not found/);
    env.updateControl({ dsDesigner: {} });
    assert.deepEqual([tool().status, tool().detail], ['ok', 'ds-designer 0.6.1 is installed']);
    await retryJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'plan-review');
  });
});

test('scope: the designer writes only in the folder of its task, and no file of ds-factory there', async () => {
  await withPages(async (repo, env) => {
    const normal = designer();
    let rel = '';
    const run = agent(script({
      designer: (req, other) => {
        normal(req, other);
        write(path.join(jobDir(repo, id), rel), 'x');
      },
    }));
    const id = brief(repo, env);
    await drive(repo, id, run);
    await approveJob(repo, id);
    for (rel of ['design/T2/pricing.html', 'design/design.json', 'design/T1/approval.json', 'design/T1/feedback-9.md', 'plan.md']) {
      const stopped = await drive(repo, id, run);
      assert.equal(stopped.reason, 'agent-violation', rel);
      assert.ok(stopped.error!.endsWith(`: ${rel}`), `${rel}: ${stopped.error}`);
      fs.rmSync(path.join(jobDir(repo, id), rel));
      await retryJob(repo, id);
    }
  });
});

test('scope: pictures of the designer\'s own check are no violation and do not stay', async () => {
  await withPages(async (repo, env) => {
    const normal = designer();
    const run = agent(script({
      designer: (req, other) => {
        normal(req, other);
        for (const dir of [folderOf(req), path.dirname(folderOf(req))]) write(path.join(dir, '.check', 'home.png'), 'x');
      },
    }));
    const id = brief(repo, env);
    await drive(repo, id, run);
    await approveJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'design-review');
    const design = path.join(jobDir(repo, id), 'design');
    for (const dir of [design, path.join(design, 'T1')]) assert.equal(fs.existsSync(path.join(dir, '.check')), false);
  });
});

test('live view: opens the current page, is shared, needs the token, and ends with the dashboard', async (t) => {
  await withPages(async (repo, env) => {
    const run = agent(script());
    const id = brief(repo, env);
    await drive(repo, id, run);
    const dash = await startDashboard(repo, 0);
    let address = '';
    try {
      const live = (token = dash.token): Promise<Response> => fetch(new URL(`/api/jobs/${id}/live`, dash.url), { method: 'POST', headers: { 'x-ds-factory-token': token }, body: '{}' });
      assert.equal((await live()).status, 409, 'there is no design at plan-review');
      await approveJob(repo, id);
      await drive(repo, id, run);
      assert.equal((await live('wrong')).status, 403);
      const [first, second] = await Promise.all([live(), live()].map(async (res) => ((await res).json() as Promise<{ url: string }>)));
      address = first.url;
      assert.equal(second.url, address);
      assert.equal(new URL(address).searchParams.get('page'), 'T1/home.html');
      assert.match(await (await fetch(address)).text(), /^live design /);

      const browser = await openBrowser();
      if (!browser) t.diagnostic('no browser installed, so the button was not clicked');
      else {
        try {
          const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
          await page.goto(dash.url);
          await page.click(`[data-job="${id}"] .name`);
          const [tab] = await Promise.all([page.context().waitForEvent('page'), page.click('[data-live]')]);
          await tab.waitForURL(address);
          assert.equal(await page.locator('[data-live]').isEnabled(), true);
        } finally {
          await browser.close();
        }
      }
    } finally {
      await dash.close();
    }
    await assert.rejects(fetch(address), 'the live view ended with the dashboard');
  });
});

test('live view: says why it cannot open', async () => {
  const env = createTestEnv('ds-factory-live-');
  try {
    await env.run(async () => assert.rejects(serveDesign(env.root, 'design'), /could not be opened: The folder "design" does not exist/));
  } finally {
    env.cleanup();
  }
});

test('narrow: a page that scrolls sideways on a small phone goes back to the designer, and a check that cannot work does not', async () => {
  for (const broken of [false, true]) {
    await withPages(async (repo, env) => {
      const calls: AgentRequest[] = [];
      const runAgent = agent(script(), calls);
      let looks = 0;
      const checkNarrow = async (): Promise<string[]> => {
        if (broken) throw new Error('no browser');
        return looks++ === 0 ? ['T1/home.html, 320 px wide: it is 333 px wide'] : [];
      };
      const go = () => runFactory(repo, { jobQuery: id, deps: { runAgent, checkNarrow } });
      const id = brief(repo, env);
      await go();
      await approveJob(repo, id);
      await go();
      assert.equal(loadJob(repo, id).stage, 'design-review', loadJob(repo, id).error);
      const designers = calls.filter((c) => c.role === 'designer');
      assert.equal(designers.length, broken ? 1 : 2);
      if (!broken) assert.match(designers[1].prompt, /T1\/home\.html, 320 px wide: it is 333 px wide/);
    });
  }
});

test('narrow: real pages are measured at 320 px, and only those for the phone', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser is installed');
  await browser.close();
  const env = createTestEnv('ds-factory-narrow-');
  try {
    await env.run(async () => {
      const wide = '<!-- REAL --><meta name="viewport" content="width=device-width"><body style="margin:0"><nav class="menu" style="width:333px">x</nav>';
      for (const [name, html] of Object.entries({ home: wide, menu: wide.replace('333px', '300px'), big: wide })) write(path.join(env.root, 'job', 'design', 'T1', `${name}.html`), html);
      const page = (file: string, size: 'desktop' | 'phone') => ({ file: `${file}.html`, title: file, sizes: [size] });
      const found = await narrowProblems(path.join(env.root, 'job'), { ...TASKS[0], pages: [page('home', 'phone'), page('menu', 'phone'), page('big', 'desktop')] });
      assert.equal(found.length, 1, found.join('\n'));
      assert.match(found[0], /^T1\/home\.html, 320 px wide: .*333 px.*nav\.menu "x"/);
    });
  } finally {
    env.cleanup();
  }
});

test('review: pictures of the app that are the same file as an approved one are named, so nobody compares them again', async () => {
  await withPages(async (repo, env) => {
    const id = brief(repo, env);
    const dir = jobDir(repo, id);
    write(path.join(dir, 'design', 'T1', 'previews', 'home-desktop-1.png'), 'same');
    write(path.join(dir, 'design', 'T1', 'previews', 'home-phone-1.png'), 'a');
    write(path.join(dir, 'round-1', 'shots', 'root-desktop.png'), 'same');
    write(path.join(dir, 'round-1', 'shots', 'root-mobile.png'), 'b');
    const ask = (role: 'reviewer-design' | 'approver'): string =>
      buildPrompt({ role, repoRoot: repo, job: { ...loadJob(repo, id), type: 'design', round: 1 }, jobDir: dir, worktree: repo, referencesDir: repo, skills: [], tasks: TASKS });
    const review = ask('reviewer-design');
    assert.match(review, /root-desktop\.png \(the same file as .*home-desktop-1\.png\)/);
    assert.doesNotMatch(review, /root-mobile\.png \(the same/);
    assert.match(review, /Do not open or compare those again/);
    assert.match(ask('approver'), /root-desktop\.png \(the same file as /);
  });
});
