// What the person sees and decides: the last look at the finished app, missing photos, where an approval came from,
// and stopping, answering and dropping a job in the dashboard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { agent, brief, drive, NOTES, PNG, TASK, toSpec, withRepo, write, type Script } from './agent.js';
import { openBrowser } from './browser.js';
import { commitAll, type TestEnv } from './helpers.js';
import { runCli } from '../src/cli.js';
import { approveJob, requestChanges, retryJob, stopJob } from '../src/commands/actions.js';
import { writeHandoff } from '../src/commands/handoff.js';
import { runFactory } from '../src/core/engine.js';
import { earlierDesigns } from '../src/core/designs.js';
import { jobDir, loadJob, saveJob } from '../src/core/jobs.js';
import { snapshotArtifacts } from '../src/core/scope.js';
import { stageHint } from '../src/core/stageHint.js';
import { startDashboard } from '../src/dashboard/server.js';
import { BrowserUnavailableError, playwrightBrowserRunner, type BrowserRunner } from '../src/quality/browser.js';
import type { AgentRequest, Job } from '../src/core/types.js';

const configOf = (repo: string): string => path.join(repo, '.ds-factory', 'config.yaml');
function change(repo: string, from: string, to: string): void {
  const text = fs.readFileSync(configOf(repo), 'utf8');
  assert.ok(text.includes(from), from);
  fs.writeFileSync(configOf(repo), text.replace(from, () => to));
  commitAll(repo, 'chore: config');
}

/** Pretends to open the app and leaves one picture for each address. */
const shots: BrowserRunner = async ({ routes, shotsDir }) => {
  const files = routes.map((r) => path.join(shotsDir, `${r.slice(1) || 'root'}-desktop.png`));
  for (const file of files) write(file, PNG);
  return { errors: [], shots: files };
};

/** One page made with ds-designer. */
const PAGE_TASK = { ...TASK, tool: 'ds-designer', pages: [{ file: 'home.html', title: 'Home', sizes: ['desktop'] }] };
const planOf = (task: object): string => `## Summary\n- plan\n\n\`\`\`json\n${JSON.stringify({ tasks: [task], icons: 'lucide' })}\n\`\`\`\n`;
const pages = (html: string): Script => ({
  planner: (req) => write(req.outputPath!, planOf(PAGE_TASK)),
  designer: (req) => {
    const dir = path.dirname(req.outputPath!);
    write(path.join(dir, 'home.html'), html);
    write(path.join(dir, 'tokens.css'), ':root { --brand: #063; }');
    write(req.outputPath!, NOTES);
  },
});
const withPages = (fn: (repo: string, env: TestEnv) => Promise<void>, dev: string): Promise<void> =>
  withRepo(async (repo, env) => {
    change(repo, 'tool: "pen.dev"', 'tool: "ds-designer"');
    if (dev) change(repo, 'design:\n', `  dev: ${dev}\ndesign:\n`);
    await fn(repo, env);
  });

async function withDashboard(repo: string, fn: (post: (id: string, verb: string, body?: object) => Promise<{ status: number; message?: string; error?: string }>, url: string) => Promise<void>): Promise<void> {
  const dashboard = await startDashboard(repo, 0, { startRun: () => undefined });
  try {
    await fn(async (id, verb, body = {}) => {
      const res = await fetch(`http://127.0.0.1:${dashboard.port}/api/jobs/${id}/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ds-factory-token': dashboard.token }, body: JSON.stringify(body) });
      return { status: res.status, ...((await res.json()) as object) };
    }, dashboard.url);
  } finally {
    await dashboard.close();
  }
}

test('final look: the person sees the finished app, can send it back, and only then it is delivered', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await toSpec(repo, id);
    assert.equal((await drive(repo, id)).stage, 'final-review');
    assert.equal(fs.existsSync(path.join(repo, 'src', 'app.txt')), false, 'not delivered yet');
    assert.match(stageHint(loadJob(repo, id)).join('\n'), /finished app/);

    await requestChanges(repo, id, 'The button is too small');
    const calls: AgentRequest[] = [];
    assert.equal((await drive(repo, id, agent({}, calls))).stage, 'final-review');
    assert.match(calls.find((c) => c.role === 'builder')!.prompt, /The button is too small/);

    await approveJob(repo, id);
    assert.equal((await drive(repo, id)).stage, 'done');
    assert.equal(JSON.parse(fs.readFileSync(path.join(jobDir(repo, id), 'final-approval.json'), 'utf8')).kind, 'final');
  }, { finalLook: true });
});

test('photos: what is still missing in the pages is said at the design and at the end', async () => {
  await withPages(async (repo, env) => {
    const run = agent(pages('<h1>Home</h1>\nPHOTO: hero\n'));
    const id = brief(repo, env);
    await drive(repo, id, run);
    await approveJob(repo, id);
    await drive(repo, id, run);
    const hints = (): string => stageHint(loadJob(repo, id)).join('\n');
    assert.match(hints(), /still missing.*hero \(1200 x 800\)/);
    await approveJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'done');
    assert.match(hints(), /still missing.*hero/);
  }, 'false');
});

test('design jobs: without a way to start the app the job stops before any design, and goes on when it is added', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(pages('<h1>Home</h1>'), calls);
    const id = brief(repo, env);
    const job = await drive(repo, id, run);
    assert.deepEqual([job.stage, job.reason, job.resumeStage], ['needs-human', 'no-start-command', 'plan']);
    assert.ok(!calls.some((c) => c.role === 'planner'));
    change(repo, 'design:\n', '  dev: false\ndesign:\n');
    await retryJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'plan-review');
  }, '');
});

test('reviewer: it gets the approved pages with their addresses, and missing pictures are no finding when there is no browser', async () => {
  await withPages(async (repo, env) => {
    const calls: AgentRequest[] = [];
    const run = agent(pages('<h1>Home</h1>'), calls);
    const id = brief(repo, env);
    await toSpec(repo, id, run);
    await drive(repo, id, run);
    const { prompt } = calls.find((c) => c.role === 'reviewer-design')!;
    for (const part of ['home.html', 'tokens.css', 'in the app at /:', 'That is no finding']) assert.ok(prompt.includes(part), part);
    assert.doesNotMatch(prompt, /unreadable, use CHANGES/);
  }, 'false');
});

test('gate: a missing browser stops the job and costs no round', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await toSpec(repo, id);
    const go = async (browserRunner: BrowserRunner): Promise<Job> => {
      await runFactory(repo, { jobQuery: id, deps: { runAgent: agent(), browserRunner } });
      return loadJob(repo, id);
    };
    const job = await go(() => Promise.reject(new BrowserUnavailableError('no browser')));
    assert.deepEqual([job.stage, job.reason, job.resumeStage, job.round], ['needs-human', 'browser-unavailable', 'gate', 1]);
    await retryJob(repo, id);
    assert.equal((await go(shots)).stage, 'done');
  }, { dev: true });
});

test('gate: a check that cannot work on this computer goes to the person, and a retry repeats only the check', async () => {
  const log: string[] = [];
  await withRepo(async (repo, env) => {
    const says = path.join(process.env.FAKE_FACTORY_DIR!, 'says.txt');
    write(path.join(repo, 'check-own.mjs'), "import fs from 'node:fs';\nconst f = `${process.env.FAKE_FACTORY_DIR}/says.txt`;\nif (fs.existsSync(f)) { console.error(fs.readFileSync(f, 'utf8')); process.exit(1); }\n");
    commitAll(repo, 'chore: check');
    const id = brief(repo, env);
    await toSpec(repo, id);
    write(says, 'npm error code EALLOWSCRIPTS\nnpm error --allow-scripts is not supported here\n');
    const calls: AgentRequest[] = [];
    await runFactory(repo, { jobQuery: id, log: (line) => log.push(line), deps: { runAgent: agent({}, calls) } });
    let job = loadJob(repo, id);
    assert.deepEqual([job.stage, job.reason, job.resumeStage, job.round], ['needs-human', 'check-cannot-run', 'gate', 1]);
    assert.match(stageHint(job).join('\n'), /EALLOWSCRIPTS; npm error --allow-scripts is not supported here.*no builder can correct it.*only the check is repeated/);
    assert.ok(log.some((line) => /gate round 1: FAIL .*EALLOWSCRIPTS/.test(line)), 'the log says why');
    fs.rmSync(says);
    await retryJob(repo, id);
    job = await drive(repo, id, agent({}, calls));
    assert.equal(job.stage, 'done', job.error);
    assert.equal(calls.filter((c) => c.role === 'builder').length, 1);
  }, { checks: ['node check-own.mjs'] });
});

test('delivery: new files of the person do not stop it, but one with the same name does, and it is kept', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await toSpec(repo, id);
    write(path.join(repo, 'my-notes.txt'), 'mine\n');
    write(path.join(repo, 'src', 'app.txt'), 'mine too\n');
    const job = await drive(repo, id);
    assert.equal(job.reason, 'local-merge-blocked');
    assert.match(job.error!, /Nothing was overwritten/);
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'app.txt'), 'utf8'), 'mine too\n');
    fs.rmSync(path.join(repo, 'src', 'app.txt'));
    await retryJob(repo, id);
    assert.equal((await drive(repo, id)).stage, 'done');
    assert.equal(fs.readFileSync(path.join(repo, 'my-notes.txt'), 'utf8'), 'mine\n');
  });
});

test('live view: pictures that the person saves are not blamed on an agent', async () => {
  await withRepo(async (repo) => {
    const dir = path.join(repo, 'job');
    write(path.join(dir, 'design', 'T1', 'home.html'), 'x');
    for (const folder of ['design/export', 'design/directions/export']) write(path.join(dir, folder, 'home.png'), PNG);
    assert.deepEqual(Object.keys(snapshotArtifacts(dir)), ['design/T1/home.html']);
  });
});

test('approvals: each one says where it came from, and a project can allow only the dashboard', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await drive(repo, id);
    await approveJob(repo, id, { via: 'chat' });
    assert.deepEqual(loadJob(repo, id).decisions?.map((d) => [d.what, d.via]), [['the plan', 'chat']]);
    await drive(repo, id);
    change(repo, 'merge_method', 'approvals: dashboard\nmerge_method');
    await assert.rejects(approveJob(repo, id, { via: 'terminal' }), /only in the dashboard/);
    await withDashboard(repo, async (post) => assert.equal((await post(id, 'approve')).status, 200));
    assert.equal(loadJob(repo, id).decisions?.at(-1)?.via, 'dashboard');
  });
});

test('dashboard: answer a question, and drop a job', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    saveJob(repo, { ...loadJob(repo, id), stage: 'needs-info', question: 'Which currency?' });
    await withDashboard(repo, async (post) => {
      assert.equal((await post(id, 'reply', { message: 'Euro' })).status, 200);
      assert.equal(loadJob(repo, id).stage, 'intake');
      assert.match(fs.readFileSync(path.join(jobDir(repo, id), 'reply-1.md'), 'utf8'), /Euro/);
      const last = (): unknown[] => [loadJob(repo, id).lastDecision?.did, loadJob(repo, id).lastDecision?.note, loadJob(repo, id).lastDecision?.via];
      assert.deepEqual(last(), ['answered the questions', 'Euro', 'dashboard']);
      await drive(repo, id);
      assert.equal((await post(id, 'reject')).status, 409, 'a reason is needed');
      assert.equal((await post(id, 'reject', { message: 'changed my mind' })).status, 200);
      assert.deepEqual([loadJob(repo, id).stage, loadJob(repo, id).reason], ['rejected', 'changed my mind']);
      assert.deepEqual(last(), ['dropped the job', 'changed my mind', 'dashboard']);
      assert.equal((await post(id, 'stop')).status, 409, 'nothing runs');
    });
  });
});

test('stop: the run ends with everything that it started, and the job can go on', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await assert.rejects(stopJob(repo, id), /no run works on job/);
    const dir = jobDir(repo, id);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, windowsHide: true, stdio: 'ignore' });
    const ended = new Promise((resolve) => child.once('exit', resolve));
    const lock = JSON.stringify({ pid: child.pid, token: 'x', startedAt: new Date().toISOString() });
    write(path.join(dir, '.lock'), lock);
    await assert.rejects(stopJob(repo, id), /no run works on job/, 'both locks must name the process');
    write(path.join(dir, '..', '.run.lock'), lock);
    await stopJob(repo, id);
    await ended;
    const job = loadJob(repo, id);
    assert.deepEqual([job.stage, job.reason, job.resumeStage], ['needs-human', 'stopped', 'intake']);
    assert.equal(job.lastDecision?.did, 'stopped the job');
    await retryJob(repo, id);
    assert.equal((await drive(repo, id)).stage, 'plan-review');
  });
});

test('designs: an approved one is kept without the work files, and the next job in the same style gets it', async () => {
  await withPages(async (repo, env) => {
    change(repo, 'notes: "Fake design tool for tests"', 'notes: "Use our spacing of 8"');
    const calls: AgentRequest[] = [];
    const run = agent(pages('<h1>Home</h1>'), calls);
    const first = brief(repo, env);
    await toSpec(repo, first, run);
    assert.equal((await drive(repo, first, run)).stage, 'done');
    const [kept] = earlierDesigns(repo);
    assert.equal(path.basename(kept), first);
    assert.deepEqual(fs.readdirSync(path.join(kept, 'T1')).sort(), ['home.html', 'notes.md', 'tokens.css']);
    assert.match(calls.find((c) => c.role === 'designer')!.prompt, /Use our spacing of 8/);

    calls.length = 0;
    const second = brief(repo, env);
    await drive(repo, second, run);
    await approveJob(repo, second);
    await drive(repo, second, run);
    for (const role of ['planner', 'designer']) assert.ok(calls.find((c) => c.role === role)!.prompt.includes(kept), role);
  }, 'false');
});

test('pictures of the app: all of a long page in parts, with what appears only after scrolling', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser installed');
  await browser.close();
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<body style="margin:0"><div style="height:${req.url === '/long' ? 4000 : 300}px">x</div><p id="end">end</p><script>new IntersectionObserver((e) => { if (e[0].isIntersecting) console.error('seen ' + location.pathname); }).observe(document.getElementById('end'))</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  await withRepo(async (repo) => {
    const shotsDir = path.join(repo, 'shots');
    write(path.join(shotsDir, 'long-desktop-9.png'), PNG);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await playwrightBrowserRunner({ baseUrl, routes: ['/long', '/short'], shotsDir, viewports: [{ name: 'desktop', width: 1000, height: 800 }] });
    assert.deepEqual(fs.readdirSync(shotsDir).sort(), ['long-desktop-1.png', 'long-desktop-2.png', 'long-desktop-3.png', 'short-desktop.png']);
    assert.ok(res.errors.some((e) => e.includes('seen /long')), 'it scrolled to the end');
  }).finally(() => server.close());
});

/** The color of one pixel, as "r,g,b". The browser reads the file, so no other package is needed. */
async function pixel(file: string, x: number, y: number): Promise<string> {
  const browser = (await openBrowser())!;
  try {
    const page = await browser.newPage();
    return await page.evaluate(
      async ([src, px, py]) => {
        const img = new Image();
        img.src = src as string;
        await img.decode();
        const ctx = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height }).getContext('2d')!;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(px as number, py as number, 1, 1).data.slice(0, 3).join(',');
      },
      [`data:image/png;base64,${fs.readFileSync(file).toString('base64')}`, x, y] as Array<string | number>,
    );
  } finally {
    await browser.close();
  }
}

/** Takes one picture of a page and returns the color of a pixel. `quiet` is for apps that load their program first. */
async function pictureOf(answer: http.RequestListener, at: [number, number], quiet?: boolean): Promise<string> {
  const server = http.createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const shotsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-factory-shots-'));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await playwrightBrowserRunner({ baseUrl, routes: ['/'], shotsDir, viewports: [{ name: 'phone', width: 300, height: 300 }], ...(quiet ? { quiet } : {}) });
    return await pixel(res.shots[0], ...at);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(shotsDir, { recursive: true, force: true });
  }
}

test('pictures of the app: a Blazor app is photographed after it has loaded, and not while it shows "10%"', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser installed');
  await browser.close();
  const answer: http.RequestListener = (req, res) => {
    if (req.url !== '/') return void setTimeout(() => res.end('x'), 700);
    res.setHeader('content-type', 'text/html');
    res.end('<link rel="icon" href="data:,"><body style="background:rgb(200,0,0)">10%<script>addEventListener("load", async () => { await fetch("/a"); await fetch("/b"); document.body.style.background = "rgb(0,200,0)"; })</script>');
  };
  assert.equal(await pictureOf(answer, [150, 150], true), '0,200,0');
});

test('pictures of the app: the badge of the Next.js development server is not in them', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser installed');
  await browser.close();
  const answer: http.RequestListener = (_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<link rel="icon" href="data:,"><body style="background:rgb(0,0,200)"><nextjs-portal style="position:fixed;left:0;bottom:0;width:60px;height:60px;background:rgb(200,0,0)"></nextjs-portal>');
  };
  assert.equal(await pictureOf(answer, [20, 280]), '0,0,200');
});

test('pictures of the app: with "narrow" it must also fit a small phone', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser is installed');
  await browser.close();
  const server = http.createServer((_req, res) => void res.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="icon" href="data:,"><body style="margin:0"><nav style="width:340px">x</nav>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const shotsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-factory-narrow-'));
  try {
    const look = (narrow: boolean) => playwrightBrowserRunner({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, routes: ['/'], shotsDir, viewports: [{ name: 'mobile', width: 390, height: 844 }], narrow });
    assert.deepEqual((await look(false)).errors, []);
    const { errors, shots: taken } = await look(true);
    assert.equal(taken.length, 1, 'no more pictures to read');
    assert.match(errors.join(), /^\/ \[mobile\] horizontal overflow: at 320px the page is 340px wide/);
  } finally {
    server.close();
    fs.rmSync(shotsDir, { recursive: true, force: true });
  }
});

test('messages: how to open the real app, what is missing after the delivery, and nothing that is gone', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await toSpec(repo, id);
    const job = await drive(repo, id);
    assert.equal(job.stage, 'final-review', job.error);
    const project = { ...job.config.project, setup: ['npm install'], dev: { command: 'npm run dev -- --port {port}', url: 'http://localhost:{port}' } };
    job.config.project = project;
    const look = stageHint(job).join('\n');
    assert.ok(look.includes(`See the app itself: in ${job.worktree} run "npm run dev -- --port 4400" and open http://localhost:4400`), look);
    assert.match(look, /Stop it before/);
    await approveJob(repo, id);
    assert.match(stageHint(loadJob(repo, id)).join('\n'), /approved and not delivered yet/);
    assert.equal((await drive(repo, id)).stage, 'done');
    const done = loadJob(repo, id);
    done.config.project = project;
    assert.match(stageHint(done).join('\n'), /Before you start the app in the project folder, run there: npm install/);

    const out: string[] = [];
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      assert.equal(await runCli(['status', id], { out: (l) => out.push(l), err: (l) => out.push(l) }), 0);
    } finally {
      process.chdir(cwd);
    }
    assert.match(out.join('\n'), /stage: done/);
    assert.doesNotMatch(out.join('\n'), /worktree: \.ds-factory/);
    const handoff = fs.readFileSync(writeHandoff(repo, id).path, 'utf8');
    assert.doesNotMatch(handoff, /Continue: |Worktree: \.ds-factory/);
    assert.match(handoff, /The job is finished/);
  }, { finalLook: true });
});

test('messages: every command for the person works without an installation', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const job = await drive(repo, id);
    for (const stage of ['plan-review', 'direction-review', 'design-review', 'final-review', 'needs-info', 'needs-human', 'build', 'delivering'] as const) {
      const text = stageHint({ ...job, stage, resumeStage: 'build' }).join('\n');
      assert.match(text, /npx ds-factory [a-z]/, stage);
      assert.doesNotMatch(text, /(?<!npx )\bds-factory (approve|request-changes|reply|retry|feedback|redesign|reject|run)/, stage);
    }
    assert.match(stageHint({ ...job, stage: 'design-review' }).join('\n'), /design\/T1\/previews\//);
  });
});
