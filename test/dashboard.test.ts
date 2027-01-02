import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import type { Browser, Page } from 'playwright';
import { openBrowser } from './browser.js';
import { startDashboard } from '../src/dashboard/server.js';
import { PAGE } from '../src/dashboard/page.js';
import { requestChanges } from '../src/commands/actions.js';
import { createBriefJob } from '../src/commands/brief.js';
import { acquireRunLock, isRunActive, tryAcquireLock } from '../src/core/lock.js';
import { jobDir, loadJob, resolveJob, saveJob } from '../src/core/jobs.js';
import type { Job } from '../src/core/types.js';
import { createFixtureRepo, createTestEnv, type TestEnv, SAMPLE_BRIEF, writeOutsideFile } from './helpers.js';

/** Relative luminance of a hex color, 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const full = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const tokens = (): Record<string, string> => Object.fromEntries([...PAGE.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{3,6})\b/gi)].map((m) => [m[1], m[2]]));

test('dashboard page: light surfaces only, and text stays readable on all of them', () => {
  const colors = tokens();
  const surfaces = Object.entries(colors).filter(([name]) => /^(paper|field|line|tint-.+)$/.test(name));
  assert.ok(surfaces.length >= 11);
  for (const [name, hex] of surfaces) {
    assert.ok(luminance(hex) > 0.7, `--${name} ${hex} is not a light color`);
    for (const text of ['ink', 'ink-soft']) assert.ok(contrast(colors[text], hex) >= 4.5, `--${text} on --${name}`);
  }
  assert.ok(contrast(colors.accent, colors.paper) >= 4.5, 'white on the primary button');
  const tones = Object.keys(colors).filter((name) => name.startsWith('tint-')).map((name) => name.slice(5));
  for (const tone of tones) assert.ok(contrast(colors[`on-${tone}`], colors[`tint-${tone}`]) >= 4.5, `text on the ${tone} label`);
  for (const [name, hex] of Object.entries(colors)) if (name.startsWith('agent-')) assert.ok(contrast(colors.paper, hex) >= 4.5, `letters on --${name}`);
  const dark = [...PAGE.matchAll(/background(?:-color)?:\s*var\(--([a-z-]+)\)/g)].map((m) => m[1]).filter((n) => n.startsWith('ink'));
  assert.deepEqual(dark, ['ink'], 'only the short messages are dark');
  assert.match(PAGE, /\.toast \{[^}]*background: var\(--ink\); color: var\(--paper\)/);
  assert.match(PAGE, /color-scheme:\s*light/);
  assert.doesNotMatch(PAGE, /prefers-color-scheme/);
  const style = /<style>([\s\S]*?)<\/style>/.exec(PAGE)?.[1] ?? '';
  const outside = [...style.replace(/--[a-z-]+:[^;]+;/g, '').matchAll(/#[0-9a-f]{3,6}\b/gi)].map((m) => m[0]);
  assert.deepEqual(outside, [], 'colors come from the tokens');
});

test('dashboard page: works offline and its script parses', () => {
  const script = /<script>([\s\S]*?)<\/script>/.exec(PAGE)?.[1] ?? '';
  assert.doesNotThrow(() => new vm.Script(script));
  assert.doesNotMatch(PAGE, /(src|href)="https?:|@import|url\(\s*['"]?https?:/);
  assert.match(PAGE, /prefers-reduced-motion/);
});

test('dashboard API: says whether a run is active and gives each job a cover', async () => {
  const env = createTestEnv('ds-factory-dash-');
  let handle: Awaited<ReturnType<typeof startDashboard>> | undefined;
  try {
    await env.run(async () => {
      const repo = createFixtureRepo(env, { delivery: 'local' });
      const job = createBriefJob(repo, writeOutsideFile(env, 'brief.md', SAMPLE_BRIEF));
      handle = await startDashboard(repo, 0);
      const list = async () => (await (await fetch(`http://127.0.0.1:${handle?.port}/api/jobs`)).json()) as { project: string; running: boolean; runningJob?: string; jobs: Array<{ cover?: string; question?: string }> };

      const idle = await list();
      assert.equal(idle.running, false);
      assert.equal(idle.runningJob, undefined);
      assert.equal(idle.project, path.basename(repo));
      assert.equal(idle.jobs[0].cover, undefined);

      for (const task of ['T1', 'T2']) {
        const dir = path.join(jobDir(repo, job.id), 'design', task, 'previews');
        fs.mkdirSync(dir, { recursive: true });
        for (const f of ['01-desktop.png', '02-mobile.png']) fs.writeFileSync(path.join(dir, f), 'x');
      }
      saveJob(repo, { ...loadJob(repo, job.id), taskIndex: 1, question: 'Which currency?' });
      const lock = acquireRunLock(repo);
      try {
        const busy = await list();
        assert.equal(busy.running, true);
        assert.equal(busy.runningJob, undefined, 'the run has not taken this job yet');
        const jobLock = tryAcquireLock(path.join(jobDir(repo, job.id), '.lock'))!;
        assert.equal((await list()).runningJob, job.id);
        jobLock.release();
        assert.match(busy.jobs[0].cover ?? '', /^\/files\/.*\/design\/T2\/previews\/01-desktop\.png$/);
        assert.equal(busy.jobs[0].question, 'Which currency?');
      } finally {
        lock.release();
      }
      assert.equal((await list()).running, false);
    });
  } finally {
    await handle?.close();
    env.cleanup();
  }
});

test('run lock: a lock left by a dead process is not an active run', () => {
  const env = createTestEnv('ds-factory-lock-');
  try {
    assert.equal(isRunActive(env.root), false);
    const lock = acquireRunLock(env.root);
    assert.equal(isRunActive(env.root), true);
    fs.writeFileSync(lock.path, JSON.stringify({ pid: 2 ** 30, token: 'x', startedAt: '' }));
    assert.equal(isRunActive(env.root), false);
    fs.writeFileSync(lock.path, '{');
    assert.equal(isRunActive(env.root), false);
  } finally {
    env.cleanup();
  }
});

test('dashboard API: one broken job folder does not hide the other jobs', async () => {
  await withDashboard(async ({ repo, ids, url }) => {
    const design = path.join(jobDir(repo, ids[0]), 'design', 'T1');
    fs.mkdirSync(design, { recursive: true });
    fs.writeFileSync(path.join(design, 'previews'), 'not a folder');
    const res = await fetch(new URL('/api/jobs', url));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { jobs: unknown[] }).jobs.length, 2);
  });
});

async function withDashboard(fn: (d: { repo: string; ids: string[]; url: string }) => Promise<void>, browser?: Browser): Promise<void> {
  const env: TestEnv = createTestEnv('ds-factory-dash-');
  let handle: Awaited<ReturnType<typeof startDashboard>> | undefined;
  try {
    await env.run(async () => {
      const repo = createFixtureRepo(env, { delivery: 'local' });
      const ids = ['a', 'b'].map((name) => createBriefJob(repo, writeOutsideFile(env, `${name}.md`, SAMPLE_BRIEF)).id);
      for (const id of ids) {
        const tasks = [1, 2].map((n) => ({ id: `T${n}`, title: `Screen ${n}`, goal: 'g', deliverable: 'd', tool: 'pencil', done_when: 'w', app_routes: ['/'] }));
        fs.writeFileSync(path.join(jobDir(repo, id), 'plan.md'), `# Plan\n\n\`\`\`json\n${JSON.stringify({ tasks })}\n\`\`\`\n`);
        saveJob(repo, { ...loadJob(repo, id), stage: 'design-review' });
      }
      handle = await startDashboard(repo, 0);
      await fn({ repo, ids, url: handle.url });
    });
  } finally {
    await browser?.close(); // first, or the server waits for the browser's open connections
    await handle?.close();
    env.cleanup();
  }
}

test('dashboard page: typed text survives, and a late answer never touches another job', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser installed');
  try {
    await withDashboard(async ({ repo, ids, url }) => {
      const page: Page = await browser.newPage({ viewport: { width: 1300, height: 1400 } });
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.goto(url);
      const open = async (id: string): Promise<void> => {
        await page.click(`[data-job="${id}"]`);
        await page.waitForSelector('#message');
      };
      const isOpen = (): Promise<boolean> => page.locator('#sheet').evaluate((el) => (el as HTMLDialogElement).open);
      const [a, b] = ids;

      // The panel covers the right side from top to bottom. A click in it, or a selection dragged out of it, keeps it open.
      await open(a);
      await page.fill('#message', 'Bigger prices');
      await page.waitForFunction(() => {
        const p = document.getElementById('sheet')!.getBoundingClientRect();
        return p.top === 0 && p.right === window.innerWidth && p.bottom === window.innerHeight;
      });
      const box = (await page.locator('#message').boundingBox())!;
      await page.mouse.move(box.x + 60, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(100, box.y + 20);
      await page.mouse.up();
      assert.equal(await isOpen(), true, 'a selection dragged out of the panel');

      // A click beside it, Escape and Back close it. The text is still there later.
      await page.mouse.click(100, 700);
      assert.equal(await isOpen(), false);
      for (const width of [1720, 1440, 1280, 1000, 700]) {
        await page.setViewportSize({ width, height: 900 });
        assert.ok(await page.locator('#main').evaluate((el) => [el, ...el.querySelectorAll('.card')].every((x) => x.scrollWidth <= x.clientWidth)), `no sideways scrolling at ${width}`);
      }
      await page.setViewportSize({ width: 1300, height: 1400 });
      await open(a);
      await page.keyboard.press('Escape');
      assert.equal(await isOpen(), false);
      assert.equal(new URL(page.url()).hash, '');
      await open(a);
      assert.equal(await page.inputValue('#message'), 'Bigger prices');
      await page.goBack();
      await page.waitForSelector('#sheet', { state: 'hidden' });
      await open(a);
      assert.equal(await page.inputValue('#message'), 'Bigger prices');

      // The next task became ready while the text was typed: nothing is sent before the person saw it.
      saveJob(repo, { ...loadJob(repo, a), taskIndex: 1 });
      await page.click('[data-act="send"]');
      await page.waitForFunction(() => document.querySelector('#problem')?.textContent?.includes('moved on'));
      assert.equal(loadJob(repo, a).stage, 'design-review');
      assert.equal(await page.inputValue('#message'), 'Bigger prices');
      assert.match(await page.innerText('#sheet'), /Design 2 of 2: Screen 2/);

      // The answer for job A arrives while job B is open.
      let release = (): void => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(`**/api/jobs/${a}/request-changes`, async (route) => {
        await held;
        await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"Job is busy"}' });
      });
      const sent = page.waitForRequest((req) => req.method() === 'POST');
      await page.click('[data-act="send"]');
      await sent;
      await page.click('[data-close]');
      await open(b);
      await page.fill('#message', 'Text for B');
      release();
      await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('Job is busy'));
      assert.equal(await isOpen(), true);
      assert.equal(await page.inputValue('#message'), 'Text for B');
      const toast = (await page.locator('#toast').boundingBox())!;
      assert.ok(toast.y < 60 && Math.abs(toast.x + toast.width / 2 - 650) < 12, 'messages show at the top center');
      assert.equal(await page.locator('#toast.bad').count(), 1, 'a failure has the red dot');
      assert.equal(await page.textContent('#problem'), '');
      assert.deepEqual(errors, []);
    }, browser);
  } finally {
    await browser.close();
  }
});

/** Runs a check on a page with the two sample jobs, in any installed browser. */
async function onPage(t: { skip(why: string): void }, fn: (d: { repo: string; ids: string[]; url: string; page: Page }) => Promise<void>): Promise<void> {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser installed');
  try {
    await withDashboard(async (d) => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await fn({ ...d, page });
      assert.deepEqual(errors, []);
    }, browser);
  } finally {
    await browser.close();
  }
}

test('dashboard header: everything in one line, and it says who is working', async (t) => {
  await onPage(t, async ({ repo, ids: [a], url, page }) => {
    saveJob(repo, { ...loadJob(repo, a), stage: 'build', type: 'develop' });
    const run = acquireRunLock(repo), job = tryAcquireLock(path.join(jobDir(repo, a), '.lock'))!;
    try {
      await page.goto(url);
      await page.waitForSelector('[data-job]');
      const middles = await page.locator('.top > *').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; }));
      assert.ok(Math.max(...middles) - Math.min(...middles) <= 2, middles.join(', '));
      assert.match(await page.innerText('#live'), /Builder is working/);
      await page.click('#live');
      await page.waitForSelector('.dock h2');
      assert.match(await page.innerText('.feed'), /Builder\s*working now/);
      assert.equal(await page.locator('[data-do]').count(), 0, 'one job runs at a time');
    } finally {
      job.release();
      run.release();
    }
  });
});

test('dashboard board: columns by step, a stopped job stays where it stopped, and jobs can be run', async (t) => {
  await onPage(t, async ({ repo, ids: [a, b], url, page }) => {
    saveJob(repo, { ...loadJob(repo, a), stage: 'needs-human', reason: 'agent-violation', resumeStage: 'design', error: 'worktree-modified: x' });
    saveJob(repo, { ...loadJob(repo, b), stage: 'plan' });
    await page.goto(url);
    await page.waitForSelector('[data-job]');
    assert.deepEqual((await page.locator('.col h3').allInnerTexts()).map((s) => s.replace(/\s+/g, ' ')), ['Plan 1', 'Design 1', 'Build 0', 'Done 0']);
    assert.match(await page.innerText(`[data-job="${a}"]`), /Stopped[\s\S]*Try again/);
    assert.match(await page.innerText(`[data-job="${b}"]`), /Ready to run[\s\S]*Run/);
    await page.click(`[data-job="${a}"] .name`);
    await page.waitForSelector('.work');
    assert.match(await page.innerText('.work'), /wrote code\. It was removed and saved/);
    await page.keyboard.press('Escape');
    await page.fill('#search', 'zzz');
    assert.match(await page.innerText('#main'), /No job matches/);
  });
});

test('dashboard list: jobs that need the person come first, and finished jobs have their own view', async (t) => {
  await onPage(t, async ({ repo, ids: [a, b], url, page }) => {
    saveJob(repo, { ...loadJob(repo, a), stage: 'done' });
    saveJob(repo, { ...loadJob(repo, b), stage: 'needs-info', question: 'Which <b>currency</b>?' });
    await page.goto(url);
    await page.click('[data-view="list"]');
    assert.deepEqual((await page.locator('.list h3').allInnerTexts()).map((s) => s.replace(/\s+/g, ' ')), ['Needs you 1', 'Finished 1']);
    await page.click(`[data-job="${b}"] .name`);
    await page.waitForSelector('.work');
    assert.match(await page.innerText('.work'), /Which <b>currency<\/b>\?/);
    await page.keyboard.press('Escape');
    await page.click('[data-view="finished"]');
    assert.equal(await page.locator('.row[data-job]').count(), 1);
    await page.reload();
    await page.waitForSelector('.row[data-job]');
    assert.equal(await page.getAttribute('[data-view="finished"]', 'aria-pressed'), 'true');
  });
});

test('dashboard panel: decisions beside the text box, and feedback only when there is something to build', async (t) => {
  await onPage(t, async ({ repo, ids: [a, b], url, page }) => {
    const previews = path.join(jobDir(repo, a), 'design', 'T1', 'previews');
    fs.mkdirSync(previews, { recursive: true });
    for (const f of ['01-desktop.png', '02-mobile.png']) fs.writeFileSync(path.join(previews, f), 'x');
    await page.goto(url);
    await page.click(`[data-job="${a}"] .name`);
    await page.waitForSelector('.foot-bar [data-act="approve-run"]');
    assert.deepEqual(await page.locator('.choices [data-act]').allInnerTexts(), ['Approve and run', 'Approve only', 'Request changes']);
    assert.deepEqual(await page.locator('.work figcaption').allTextContents(), ['Desktop', 'Mobile']);
    assert.match(await page.innerText('.work'), /Design 1 of 2: Screen 1/);

    const stopped = { ...loadJob(repo, b), stage: 'needs-human' as const, reason: 'agent-error', resumeStage: 'plan' as const };
    saveJob(repo, stopped);
    await page.goto(new URL('/', url).href);
    await page.click(`[data-job="${b}"] .name`);
    await page.waitForSelector('[data-act="retry"]');
    assert.equal(await page.locator('[data-act="write"]').count(), 0);
    saveJob(repo, { ...stopped, designHash: 'x' });
    await page.reload();
    await page.waitForSelector('[data-act="write"]');
  });
});

test('dashboard panel: asking for changes never ends in an error', async (t) => {
  await onPage(t, async ({ repo, ids: [a], url, page }) => {
    await page.goto(url);
    await page.click(`[data-job="${a}"] .name`);
    await page.click('[data-act="write"]');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'message');
    assert.equal(await page.textContent('#problem'), '');
    // While writing, only sending or cancelling is possible, so an approval cannot swallow the text.
    assert.equal(await page.isVisible('[data-act="approve-run"]'), false);
    assert.equal(await page.isDisabled('[data-act="send"]'), true);
    await page.click('[data-act="cancel"]');
    assert.equal(await page.isVisible('[data-act="approve-run"]'), true);

    // Typing without the button works too.
    await page.fill('#message', 'Shorter headline');
    assert.equal(await page.isDisabled('[data-act="send"]'), false);
    await page.click('[data-act="send"]');
    await page.waitForSelector('#sheet', { state: 'hidden' });
    assert.equal(loadJob(repo, a).stage, 'design');
    assert.match(fs.readFileSync(path.join(jobDir(repo, a), 'design', 'T1', 'feedback-1.md'), 'utf8'), /Shorter headline/);
  });
});

test('dashboard files: shown as pages, and text from an agent never becomes code', async (t) => {
  await onPage(t, async ({ repo, ids: [a], url, page }) => {
    const tick = String.fromCharCode(96), fence = tick.repeat(3);
    fs.writeFileSync(path.join(jobDir(repo, a), 'intake.md'), [
      '## Summary', '- Changes the **look**', '- Keeps ' + tick + 'Menu.tsx' + tick, '', '| Part | Choice |', '|---|---|', '| Hero | <b>new</b> |', '',
      '<img src=x onerror="window.hacked = 1">', '[bad](javascript:window.hacked=1) [good](https://example.com/a)', '',
      fence + 'json', JSON.stringify({ decision: 'ACCEPT', risk: 'low', design_kind: 'extend', scope: '<script>window.hacked = 1</scr' + 'ipt>', questions: [] }), fence, '', fence, 'unclosed <i>code</i>',
    ].join('\n'));
    await page.goto(url);
    await page.click(`[data-job="${a}"] .name`);
    await page.click('[data-file="intake.md"]');
    await page.waitForSelector('#viewer .lead');
    assert.equal(await page.locator('.foot-bar').count(), 0, 'nothing to approve while reading a file');
    const text = await page.innerText('#viewer');
    for (const part of ['Notes', 'Menu.tsx', '<b>new</b>', '<img src=x', 'Low risk', '<script>', 'unclosed <i>code</i>']) assert.ok(text.includes(part), part);
    assert.doesNotMatch(text, /"decision"|\*\*|Questions|Accepted|Summary/);
    assert.ok(text.indexOf('<script>') < text.indexOf('Menu.tsx'), 'what will be done comes before the notes');
    assert.deepEqual(await page.locator('#viewer a').evaluateAll((els) => els.map((el) => el.getAttribute('href'))), ['https://example.com/a']);
    assert.equal(await page.locator('#viewer img, #viewer script, #viewer i, #viewer b').count(), 0);
    assert.equal(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked), undefined);

    await page.click('.pages [data-file="plan.md"]');
    await page.waitForSelector('#viewer .task');
    assert.equal(await page.locator('#viewer .task').count(), 2);
    assert.doesNotMatch(await page.innerText('#viewer'), /"tasks"/);
    assert.match(await page.innerText('.by'), /Planner/);
    await page.click('[data-back]');
    await page.waitForSelector('.foot-bar');
  });
});

test('dashboard panel: the address opens the job again after a reload', async (t) => {
  await onPage(t, async ({ ids: [a], url, page }) => {
    await page.goto(url);
    await page.click(`[data-job="${a}"] .name`);
    await page.waitForSelector('.dock h2');
    await page.reload();
    await page.waitForSelector('.dock h2');
    await page.click('[data-close]');
    assert.equal(new URL(page.url()).hash, '');
    // It slides out as it came in: still there at first, gone soon after.
    assert.equal(await page.locator('#sheet').evaluate((el) => el.getAnimations().length > 0 && getComputedStyle(el).display === 'flex'), true);
    await page.waitForSelector('#sheet', { state: 'hidden' });
  });
});

test('dashboard header: says how many jobs need the person, and takes them there', async (t) => {
  await onPage(t, async ({ repo, ids: [a, b], url, page }) => {
    await page.goto(url);
    await page.waitForSelector('#needs');
    assert.equal((await page.innerText('#needs')).replace(/\s+/g, ' '), '2 jobs need you');
    assert.equal(await page.isVisible('#live'), false, 'an idle factory is not worth a message');
    await page.click('#needs');
    assert.match(await page.innerText('.list h3'), /Needs you/);
    saveJob(repo, { ...loadJob(repo, a), stage: 'plan' });
    saveJob(repo, { ...loadJob(repo, b), stage: 'done' });
    await page.reload();
    await page.waitForSelector('.row[data-job]');
    assert.equal(await page.isVisible('#needs'), false);
    assert.match(await page.innerText('#live'), /Nothing to do right now/);
    assert.match(await page.innerText(`[data-job="${a}"]`), /Ready to run/);
  });
});

test('dashboard labels: come from what intake decided', async (t) => {
  await onPage(t, async ({ repo, ids: [a, b], url, page }) => {
    saveJob(repo, { ...loadJob(repo, a), type: 'design', designKind: 'redesign', risk: 'high', surfaces: ['ui', 'security'] });
    saveJob(repo, { ...loadJob(repo, b), type: 'develop', designKind: 'extend', risk: 'low', surfaces: ['ui'] });
    await page.goto(url);
    const labels = (id: string): Promise<string[]> => page.locator(`[data-job="${id}"] .labels .label`).allTextContents();
    await page.waitForSelector('.label');
    assert.deepEqual(await labels(a), ['High risk', 'Design', 'Redesign', 'Security']);
    assert.deepEqual(await labels(b), ['Develop'], 'a card shows only what sets the job apart');
    await page.click(`[data-job="${b}"] .name`);
    await page.waitForSelector('.fields');
    assert.deepEqual(await page.locator('.fields .label').allTextContents(), ['Develop', 'UI']);
  });
});

test('dashboard activity: agents and the person in one list, newest first', async (t) => {
  await onPage(t, async ({ repo, ids: [a], url, page }) => {
    saveJob(repo, { ...loadJob(repo, a), metrics: [{ role: 'planner', stage: 'plan', startedAt: new Date(Date.now() - 600_000).toISOString(), seconds: 120, tokens: 192_267, costUsd: 0.034 }] });
    await requestChanges(repo, a, 'Shorter <b>headline</b>');
    await page.goto(url);
    await page.click(`[data-job="${a}"] .name`);
    await page.waitForSelector('.feed li');
    const entries = await page.locator('.feed li').allInnerTexts();
    assert.equal(entries.length, 2);
    assert.match(entries[0], /You\s*about design 1, just now\s*Shorter <b>headline<\/b>/);
    assert.match(entries[1], /Planner\s*8.min.ago\s*Wrote the plan \(2 min, 192k tokens, \$0\.03\)/);
    assert.doesNotMatch(entries[0], /Summary|Human requested/);
  });
});

test('dashboard run: starts one job at a time, needs the token, and shows why a run failed', async () => {
  const env = createTestEnv('ds-factory-dash-');
  let handle: Awaited<ReturnType<typeof startDashboard>> | undefined;
  try {
    await env.run(async () => {
      const repo = createFixtureRepo(env, { delivery: 'local' });
      const [a, b] = ['a', 'b'].map((name) => createBriefJob(repo, writeOutsideFile(env, `${name}.md`, SAMPLE_BRIEF)).id);
      const runs: Array<{ id: string; done: (problem?: string) => void }> = [];
      handle = await startDashboard(repo, 0, { startRun: (_root, id, _log, done) => void runs.push({ id, done }) });
      const base = `http://127.0.0.1:${handle.port}`;
      const post = async (id: string, action: string, body: object = {}, token = handle!.token) => {
        const res = await fetch(`${base}/api/jobs/${id}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ds-factory-token': token }, body: JSON.stringify(body) });
        return { status: res.status, body: (await res.json()) as { error?: string } };
      };
      const list = async () => (await (await fetch(`${base}/api/jobs`)).json()) as { running: boolean; runningJob?: string; jobs: Array<{ id: string; runProblem?: string }> };

      assert.equal((await post(a, 'run', {}, 'wrong')).status, 403);
      assert.equal(runs.length, 0);
      assert.equal((await post(a, 'run')).status, 200);
      assert.deepEqual([runs[0].id, (await list()).runningJob], [a, a]);
      const second = await post(b, 'run');
      assert.equal(second.status, 409);
      assert.match(second.body.error ?? '', /Only one job runs at a time/);

      // "Approve and run" is done completely or not at all.
      const plan = `## Summary\n- p\n\n\`\`\`json\n${JSON.stringify({ tasks: [{ id: 'T1', title: 't', goal: 'g', deliverable: 'd', tool: 'x', done_when: 'w', app_routes: [] }] })}\n\`\`\`\n`;
      fs.writeFileSync(path.join(jobDir(repo, b), 'plan.md'), plan);
      saveJob(repo, { ...loadJob(repo, b), stage: 'plan-review' });
      assert.equal((await post(b, 'approve', { run: true })).status, 409);
      assert.equal(loadJob(repo, b).stage, 'plan-review');

      runs[0].done('Session limit reached');
      assert.equal((await list()).jobs.find((j) => j.id === a)?.runProblem, 'Session limit reached');
      assert.equal((await post(b, 'approve', { run: true })).status, 200);
      assert.deepEqual([loadJob(repo, b).stage, runs[1].id], ['design', b]);
      runs[1].done();

      // "Send and run" follows the same rule.
      saveJob(repo, { ...loadJob(repo, b), stage: 'design-review' });
      assert.equal((await post(b, 'request-changes', { message: 'Shorter', run: true })).status, 200);
      assert.deepEqual([loadJob(repo, b).stage, runs.at(-1)!.id], ['design', b]);
      runs.at(-1)!.done();

      assert.equal((await post(b, 'approve')).status, 409);
      saveJob(repo, { ...loadJob(repo, b), stage: 'needs-human', reason: 'agent-error', resumeStage: 'design' });
      assert.equal((await post(b, 'run')).status, 409, 'a stopped job needs a retry');
      assert.equal((await post(b, 'retry')).status, 200);
      assert.deepEqual([loadJob(repo, b).stage, runs.at(-1)!.id], ['design', b]);
      runs.at(-1)!.done();
    });
  } finally {
    await handle?.close();
    env.cleanup();
  }
});

test('dashboard tokens: what each agent used, and runs that reported nothing', async (t) => {
  await onPage(t, async ({ repo, ids: [a, b], url, page }) => {
    const run = (role: string, tokens?: number) => ({ role, stage: 'design', startedAt: new Date().toISOString(), seconds: 120, ...(tokens ? { tokens } : {}) });
    const metrics = [run('intake', 36_983), run('planner'), run('planner', 192_267), run('designer', 7_269_839), run('designer', 1_149_556), run('approver')];
    saveJob(repo, { ...loadJob(repo, a), metrics } as ReturnType<typeof loadJob>);
    await page.goto(url);
    await page.click(`[data-job="${a}"] .name`);
    const rows = (await page.locator('.use tbody tr').allInnerTexts()).map((r) => r.replace(/\s+/g, ' ').trim());
    assert.deepEqual(rows, ['Intake 1 37k under 1%', 'Planner 2 192k 2%', 'Designer 2 8.4M 97%', 'Approver 1 unknown']);
    assert.match(await page.locator('.use + .hint').innerText(), /2 runs reported no tokens/);
    assert.match(await page.locator('.fields').innerText(), /12 min, 8\.6M tokens/);
    await page.goto(url);
    await page.click(`[data-job="${b}"] .name`);
    await page.waitForSelector('.more-info');
    assert.equal(await page.locator('.use').count(), 0, 'nothing to show yet');
  });
});

test('dashboard address: without the token it works only in the browser that had the whole one', async (t) => {
  await onPage(t, async ({ repo, ids: [a], url, page }) => {
    saveJob(repo, { ...loadJob(repo, a), stage: 'plan-review' });
    const plain = new URL('/', url).href;
    const stop = async (): Promise<string> => page.evaluate(`post('${a}', 'stop', {}).then(() => 'done', (e) => e.message)`);
    await page.goto(plain);
    assert.match(await stop(), /This browser may only look\. To decide here, open the whole address/);
    await page.goto(url);
    await page.goto(plain);
    assert.match(await stop(), /no run works on job/, 'the token was right');
  });
});

test('dashboard run: without a stand-in, it starts a process with its own log', async () => {
  await withDashboard(async ({ repo, ids: [a], url }) => {
    saveJob(repo, { ...loadJob(repo, a), stage: 'plan' });
    const token = new URL(url).searchParams.get('token') ?? '';
    assert.ok(token.length >= 32, 'the token of its own is long');
    const res = await fetch(new URL(`/api/jobs/${a}/run`, url), { method: 'POST', headers: { 'x-ds-factory-token': token }, body: '{}' });
    assert.equal(res.status, 200, await res.text());
    // The tests run from src/, where no cli.js is. So the process ends with an error, and the dashboard shows it.
    const problem = async (): Promise<string | undefined> => ((await (await fetch(new URL('/api/jobs', url))).json()) as { jobs: Array<{ id: string; runProblem?: string }> }).jobs.find((j) => j.id === a)?.runProblem;
    for (let i = 0; i < 100 && !(await problem()); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(await problem());
    assert.match(fs.readdirSync(path.join(jobDir(repo, a), 'logs')).join(), /run-\d+\.log/);
  });
});

test('dashboard page: the panel shows the short job number, and the copied command works with it', async (t) => {
  const browser = await openBrowser();
  if (!browser) return t.skip('no browser installed');
  try {
    await withDashboard(async ({ repo, ids, url }) => {
      const [a, b] = ids;
      saveJob(repo, { ...loadJob(repo, a), stage: 'needs-human', reason: 'max-rounds' });
      const page = await browser.newPage();
      const open = async (): Promise<{ header: string; commands: string[] }> => {
        await page.goto(url);
        await page.click(`[data-job="${a}"]`);
        await page.waitForSelector('.dock h2');
        const commands = await page.locator('#sheet [data-copy]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.copy ?? ''));
        return { header: await page.innerText('.bar'), commands };
      };
      const number = a.split('-')[0];
      const short = await open();
      assert.match(short.header, new RegExp(`Job\\s+${number}(\\s|$)`));
      assert.ok(short.commands.some((c) => c.startsWith(`npx ds-factory redesign ${number} -m `)), short.commands.join('\n'));
      assert.equal(resolveJob(repo, number).id, a);

      // Two jobs with the same number: only the full id is safe.
      fs.renameSync(jobDir(repo, b), jobDir(repo, `${number}-other`));
      saveJob(repo, { ...loadJob(repo, `${number}-other`), id: `${number}-other` });
      assert.ok((await open()).commands.some((c) => c.startsWith(`npx ds-factory redesign ${a} -m `)));
    }, browser);
  } finally {
    await browser.close();
  }
});

test('dashboard: a mobile job says what the build needs, and how to see the finished app', async (t) => {
  await onPage(t, async ({ repo, ids: [a, b], url, page }) => {
    const mobile = (id: string): Job => {
      const job = loadJob(repo, id);
      job.config.project = { root: '.', setup: [], checks: [], dev: false, type: 'mobile-app', stack: 'flutter' };
      return job;
    };
    const open = async (id: string): Promise<string> => {
      await page.goto(url);
      await page.reload();
      await page.click(`[data-job="${id}"] .name`);
      await page.waitForSelector('.work');
      const text = await page.innerText('.work');
      await page.keyboard.press('Escape');
      return text;
    };
    const licenses = { what: 'Android licenses', fix: 'Run: flutter doctor --android-licenses', blocks: true };
    saveJob(repo, { ...mobile(a), stage: 'plan-review', missing: [licenses] });
    assert.match(await open(a), /Needed before the build[\s\S]*Android licenses\. Run: flutter doctor --android-licenses/);

    saveJob(repo, { ...mobile(b), stage: 'final-review', phoneStart: 'flutter emulators --launch Pixel_3' });
    const look = await open(b);
    assert.match(look, /No agent has seen it/);
    assert.match(look, /flutter emulators --launch Pixel_3\s+cd ".*"\s+flutter run/);

    saveJob(repo, { ...mobile(b), stage: 'needs-human', reason: 'tools-missing', resumeStage: 'build', question: 'The build cannot start yet. Missing on this computer:\n- .NET SDK. Install it: https://dotnet.microsoft.com/download' });
    assert.match(await open(b), /does not have everything that the build needs[\s\S]*Missing on this computer:\n- \.NET SDK/);
  });
});
