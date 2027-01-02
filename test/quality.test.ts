// What keeps a design from looking generated: real pictures and icons, a choice of directions, a critic, notes about the references, and at most one effect.
import test from 'node:test';
import { folderOfBrief, jobReferences } from '../src/core/references.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agent, brief, drive, NOTES, PNG, TASK, withRepo, write } from './agent.js';
import { createTestEnv } from './helpers.js';
import { addArtwork, approveJob, redesignJob, requestChanges, retryJob } from '../src/commands/actions.js';
import { createBriefJob } from '../src/commands/brief.js';
import { artworkOf, saveArtwork } from '../src/core/artwork.js';
import { loadConfig } from '../src/core/config.js';
import { missingReferenceNotes, parseArtwork, parseDirections, parseEffect, parseIcons } from '../src/core/contracts.js';
import { criticText } from '../src/core/directions.js';
import { detectIconSet, loadIcons } from '../src/core/icons.js';
import { jobDir, loadJob, saveJob } from '../src/core/jobs.js';
import { startPictureServer } from '../src/core/pictureServer.js';
import { startDashboard } from '../src/dashboard/server.js';
import { defaultAnswers, renderConfig } from '../src/setup/render.js';
import { runCli } from '../src/cli.js';
import type { AgentRequest } from '../src/core/types.js';

const HERO = { name: 'hero-figure', shows: 'A raccoon that sprints', size: '1200x1400', prompt: 'A raccoon made of lime glass, side view.' };
const planWith = (extra: object = {}, text = ''): string => `## Summary\n- plan\n\n${text}\n\`\`\`json\n${JSON.stringify({ tasks: [TASK], ...extra })}\n\`\`\`\n`;
const DIRECTIONS = `${NOTES}\n## A: Night run\nThe figure fills the right half.\nIt is bold.\n\nMore text.\n\n## B: Field notes\nType leads.\n\n## Direction C - Trail map\nThe map leads.\n`;

/** Intake that says how much of the look is open. */
const intake = (kind: string) => (req: AgentRequest): void => write(req.outputPath!, `## Summary\n- ok\n\n\`\`\`json\n${JSON.stringify({ decision: 'ACCEPT', risk: 'low', surfaces: ['ui'], scope: 's', design_kind: kind })}\n\`\`\`\n`);
/** A designer that makes three directions when it is asked for them, and new notes every time. */
const designer = (req: AgentRequest, normal: () => void): void => {
  if (req.taskId !== 'directions') {
    normal();
    return write(req.outputPath!, `${NOTES}\nRun ${Date.now()} ${Math.random()}\n`);
  }
  for (const id of ['A', 'B', 'C']) write(path.join(path.dirname(req.outputPath!), 'previews', `${id}.png`), PNG);
  write(req.outputPath!, `${DIRECTIONS}\nRun ${Math.random()}\n`);
};
const isCritic = (req: AgentRequest): boolean => req.role === 'reviewer-design' && /critique-\d+\.md$/.test(req.outputPath!);
const verdict = (req: AgentRequest, word: string, finding = 'the menu gaps are uneven'): void => write(req.outputPath!, `## Summary\n- The headline first\n\n## Findings\n1. ${finding}\n\nVERDICT: ${word}\n`);
const work = (calls: AgentRequest[]): string[] => calls.filter((c) => c.role === 'designer' || isCritic(c)).map((c) => (isCritic(c) ? 'critic' : c.taskId!));
const usePenpot = (repo: string): void => {
  const file = path.join(repo, '.ds-factory', 'config.yaml');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('tool: "pen.dev"', 'tool: "Penpot"'));
};

test('artwork: the plan names the pictures, and mistakes are refused', () => {
  assert.deepEqual(parseArtwork(planWith()), [], 'plans of older versions have none');
  assert.deepEqual(parseArtwork(planWith({ artwork: [{ ...HERO, file: 'docs\\references\\hero.jpg' }] })), [{ ...HERO, file: 'hero.jpg' }]);
  const bad = (change: object, error: RegExp): void => assert.throws(() => parseArtwork(planWith({ artwork: [{ ...HERO, ...change }] })), error);
  bad({ name: '../evil' }, /invalid artwork name/);
  bad({ size: 'large' }, /size in pixels/);
  bad({ prompt: '' }, /missing prompt/);
  bad({ file: '../../secret.png' }, /inside docs\/references/);
  assert.throws(() => parseArtwork(planWith({ artwork: [HERO, HERO] })), /same name/);
  assert.throws(() => parseArtwork(planWith({ artwork: Array.from({ length: 7 }, (_, i) => ({ ...HERO, name: `p${i}` })) })), /at most 6/);
});

test('artwork: a picture of the person wins over the reference, in its real format, and replaces the old one', () => {
  const env = createTestEnv('ds-factory-quality-');
  try {
    const dir = path.join(env.root, 'job');
    write(path.join(dir, 'plan.md'), planWith({ artwork: [{ ...HERO, file: 'hero.png' }] }));
    assert.equal(artworkOf(env.root, dir)[0].path, undefined);
    write(path.join(env.root, 'docs', 'references', 'hero.png'), PNG);
    assert.match(artworkOf(env.root, dir)[0].path!, /references/);
    saveArtwork(dir, HERO.name, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]));
    saveArtwork(dir, HERO.name, PNG);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'artwork')), ['hero-figure.png']);
    assert.match(artworkOf(env.root, dir)[0].path!, /job.artwork.hero-figure\.png$/);
    assert.throws(() => saveArtwork(dir, HERO.name, Buffer.from('<svg/>')), /not a PNG, JPG or WebP/);
    assert.throws(() => saveArtwork(dir, HERO.name, Buffer.alloc(9 * 1024 * 1024)), /At most 8 MB/);
  } finally {
    env.cleanup();
  }
});

test('picture server: Penpot gets text it can read, and nobody else gets anything', async () => {
  const env = createTestEnv('ds-factory-quality-');
  const file = path.join(env.root, 'hero.png');
  const server = await startPictureServer((name) => (name === 'hero' ? file : undefined));
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{24}$/);
    assert.equal((await fetch(`${server.url}/hero`)).status, 404, 'not made yet');
    write(file, PNG);
    const res = await fetch(`${server.url}/hero`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const [mime, data] = (await res.text()).split(',');
    assert.deepEqual([mime, Buffer.from(data, 'base64').equals(PNG)], ['image/png', true]);
    // The question that a browser asks before Penpot may load it.
    const ask = await fetch(`${server.url}/hero`, { method: 'OPTIONS', headers: { 'access-control-request-headers': 'authorization' } });
    assert.deepEqual([ask.status, ask.headers.get('access-control-allow-headers'), ask.headers.get('access-control-allow-private-network')], [204, 'authorization', 'true']);
    assert.equal((await fetch(`${server.url}/other`)).status, 404);
    assert.equal((await fetch(server.url.replace(/[0-9a-f]{24}$/, 'x/hero'))).status, 404);
  } finally {
    await server.close();
    env.cleanup();
  }
  await assert.rejects(fetch(`${server.url}/hero`), 'closed with the run');
});

test('artwork: the designer gets the address while it works, and may make a missing picture', async () => {
  await withRepo(async (repo, env) => {
    usePenpot(repo);
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    let seen = '';
    const run = agent({
      planner: (req) => write(req.outputPath!, planWith({ artwork: [HERO, { ...HERO, name: 'badge' }] })),
    }, calls);
    await drive(repo, id, run);
    await assert.rejects(addArtwork(repo, id, 'other', PNG), /asks for no picture "other".*hero-figure, badge/);
    assert.match((await addArtwork(repo, id, HERO.name, PNG)).message, /saved/);
    assert.deepEqual(loadJob(repo, id).ownArtwork, [HERO.name]);
    assert.match((await approveJob(repo, id)).message, /Still missing: badge\./);
    const dir = jobDir(repo, id);
    const job = await drive(repo, id, async (req) => {
      if (req.role === 'designer') {
        const url = /http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{24}/.exec(req.prompt)![0];
        write(path.join(dir, 'artwork', 'badge.png'), PNG);
        seen = await (await fetch(`${url}/badge`)).text();
      }
      return run(req);
    });
    assert.equal(job.stage, 'design-review', job.error);
    assert.match(seen, /^image\/png,/);
    const prompt = calls.find((c) => c.role === 'designer')!.prompt;
    assert.match(prompt, /hero-figure \(1200x1400\): A raccoon that sprints\. Ready: /);
    assert.match(prompt, /badge \(1200x1400\).*Missing[\s\S]*tool that creates images/);
    assert.doesNotMatch(prompt, new RegExp(PNG.toString('base64').slice(0, 40)), 'the picture itself costs no tokens');
  });
});

const EFFECT = { where: 'behind the headline on /', looks: 'warm amber light on dark brown', moves: 'one soft light drifts to the right in 20 seconds', still: 'the light rests right of the headline' };

test('icons and effect: the plan names one set and at most one effect, and mistakes are refused', () => {
  assert.deepEqual([parseIcons(planWith()), parseEffect(planWith())], [undefined, undefined], 'plans of older versions have none');
  assert.equal(parseEffect(planWith({ effect: null })), undefined);
  assert.equal(parseIcons(planWith({ icons: 'lucide' })), 'lucide');
  assert.equal(parseIcons(planWith({ icons: 'project' })), 'project');
  for (const icons of ['hand-drawn', 'constructor', 3]) assert.throws(() => parseIcons(planWith({ icons })), /must be one of lucide, phosphor/);
  assert.deepEqual(parseEffect(planWith({ effect: { ...EFFECT, mouse: ' ' } })), EFFECT);
  assert.equal(parseEffect(planWith({ effect: { ...EFFECT, mouse: 'the light leans to it' } }))?.mouse, 'the light leans to it');
  assert.throws(() => parseEffect(planWith({ effect: [EFFECT, EFFECT] })), /Only one effect/);
  assert.throws(() => parseEffect(planWith({ effect: { ...EFFECT, still: '' } })), /missing still/);
});

test('icons: the set that the project uses is found by its packages', () => {
  const env = createTestEnv('ds-factory-quality-');
  try {
    const uses = (...names: string[]) => {
      write(path.join(env.root, 'app', 'package.json'), JSON.stringify({ dependencies: Object.fromEntries(names.map((n) => [n, '1'])) }));
      return detectIconSet(env.root, 'app');
    };
    assert.equal(detectIconSet(env.root, 'app'), undefined, 'no package.json');
    assert.equal(uses('react'), undefined);
    assert.equal(uses('react', 'lucide-react'), 'lucide');
    assert.equal(uses('@phosphor-icons/react'), 'phosphor');
    assert.equal(uses('@tabler/icons-react'), 'tabler');
    assert.equal(uses('@heroicons/react'), 'heroicons');
    assert.equal(uses('react-icons'), 'project');
  } finally {
    env.cleanup();
  }
});

test('icons: real SVG files, with other names of an icon, and without unknown or unsafe ones', async () => {
  const asked: string[] = [];
  const get = (async (url: string) => {
    asked.push(url);
    return Response.json({ width: 24, height: 24, icons: { house: { body: '<path d="M1 1"/>' }, bad: { body: '<script>x</script>' } }, aliases: { home: { parent: 'house' }, turned: { parent: 'house', rotate: 1 } } });
  }) as typeof fetch;
  const icons = await loadIcons('phosphor', ['home', 'home', '../x', 'nope', 'bad', 'turned'], get);
  assert.deepEqual(asked, ['https://api.iconify.design/ph.json?icons=home,nope,bad,turned']);
  assert.deepEqual(icons, { home: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M1 1"/></svg>' });
  assert.deepEqual(await loadIcons('lucide', ['../x'], get), {});
  await assert.rejects(loadIcons('lucide', ['home'], (async () => new Response('', { status: 503 })) as typeof fetch), /answered 503/);

  const server = await startPictureServer(() => undefined, async (names) => {
    if (names.includes('broken')) throw new Error('no network');
    return Object.fromEntries(names.map((n) => [n, '<svg/>']));
  });
  try {
    assert.deepEqual(await (await fetch(`${server.url}/icons/home,arrow-right`)).json(), { home: '<svg/>', 'arrow-right': '<svg/>' });
    const failed = await fetch(`${server.url}/icons/broken`);
    assert.deepEqual([failed.status, await failed.text()], [502, 'no network']);
    assert.equal((await fetch(server.url.replace(/[0-9a-f]{24}$/, 'x/icons/home'))).status, 404);
  } finally {
    await server.close();
  }
});

test('icons and effect: every role gets its part, and a wrong set goes back to the planner', async () => {
  await withRepo(async (repo, env) => {
    usePenpot(repo);
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    let plans = 0;
    const run = agent({
      planner: (req) => write(req.outputPath!, planWith({ icons: plans++ ? 'tabler' : 'drawn', effect: EFFECT })),
    }, calls);
    let job = await drive(repo, id, run);
    assert.equal(job.stage, 'plan-review', job.error);
    const prompt = (role: string): string => calls.filter((c) => c.role === role).at(-1)!.prompt;
    assert.equal(plans, 2);
    assert.match(calls.filter((c) => c.role === 'planner')[0].prompt, /"icons": "lucide"[\s\S]*null is the normal answer/);
    assert.match(prompt('planner'), /must be one of lucide/);
    await approveJob(repo, id);
    job = await drive(repo, id, run);
    assert.equal(job.stage, 'design-review', job.error);
    assert.match(prompt('designer'), /Every icon comes from one set: Tabler[\s\S]*127\.0\.0\.1:\d+\/[0-9a-f]{24}\/icons\/[\s\S]*Draw its still version/);
    assert.doesNotMatch(prompt('designer'), /fragment shader/, 'the code rules are for the builder');
    await approveJob(repo, id);
    job = await drive(repo, id, run);
    for (const role of ['spec-writer', 'builder']) assert.match(prompt(role), /All icons come from Tabler[\s\S]*warm amber light[\s\S]*prefers-reduced-motion[\s\S]*30 frames per second/, role);
    assert.match(prompt('reviewer-code'), /Rules for the moving effect/);
    assert.match(prompt('reviewer-design'), /one moment of it or its still version/);
  });
});

test('directions: the person picks one of three, and only that one is finished', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const run = agent({ intake: intake('new'), designer }, calls);
    await drive(repo, id, run);
    await approveJob(repo, id);
    let job = await drive(repo, id, run);
    assert.equal(job.stage, 'direction-review', job.error);
    assert.match(calls.at(-1)!.prompt, /## How to make the three directions/);
    await assert.rejects(approveJob(repo, id), /--pick A\|B\|C/);
    await assert.rejects(approveJob(repo, id, { pick: 'D' }), /--pick/);

    await requestChanges(repo, id, 'much bolder');
    job = await drive(repo, id, run);
    assert.equal(job.stage, 'direction-review', job.error);
    assert.match(calls.at(-1)!.prompt, /much bolder/);

    await approveJob(repo, id, { pick: 'b', note: 'darker please' });
    assert.deepEqual(loadJob(repo, id).direction, { id: 'B', name: 'Field notes', idea: 'Type leads.', note: 'darker please' });
    job = await drive(repo, id, run);
    assert.equal(job.stage, 'design-review', job.error);
    assert.deepEqual(work(calls), ['directions', 'directions', 'T1']);
    const prompt = calls.at(-1)!.prompt;
    assert.match(prompt, /## The direction that the human picked\nB: Field notes[\s\S]*darker please[\s\S]*previews.B\.png/);
    assert.doesNotMatch(prompt, /Night run|How to make the three directions/);
    await assert.rejects(approveJob(repo, id, { pick: 'A' }), /Cannot pick/);
    await approveJob(repo, id);
    assert.equal(loadJob(repo, id).stage, 'spec', 'the directions are no design task');
  }, { directions: true });
});

test('directions: only when switched on and the look is new, and again after a redesign', async () => {
  const first = async (kind: string, directions?: boolean): Promise<string> => {
    let stage = '';
    await withRepo(async (repo, env) => {
      const file = path.join(repo, '.ds-factory', 'config.yaml');
      if (directions !== undefined) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('  critic_rounds: 0', `  critic_rounds: 0\n  directions: ${directions}`));
      const id = brief(repo, env);
      const run = agent({ intake: intake(kind), designer });
      await drive(repo, id, run);
      await approveJob(repo, id);
      stage = (await drive(repo, id, run)).stage;
    });
    return stage;
  };
  assert.deepEqual([await first('new'), await first('redesign')], ['design-review', 'design-review'], 'one version by default');
  assert.deepEqual([await first('new', false), await first('extend', true), await first('redesign', true)], ['design-review', 'design-review', 'direction-review']);
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    let fail = false;
    const run = agent({ intake: intake('new'), designer: (req, normal) => { if (!fail) designer(req, normal); } });
    await drive(repo, id, run);
    await approveJob(repo, id);
    await drive(repo, id, run);
    await approveJob(repo, id, { pick: 'A' });
    fail = true;
    assert.equal((await drive(repo, id, run)).stage, 'needs-human');
    await redesignJob(repo, id, 'start again');
    assert.equal(loadJob(repo, id).direction, undefined);
    fail = false;
    await drive(repo, id, run);
    await approveJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'direction-review');
  }, { directions: true });
});

test('directions: the notes need all three, with a name and an idea', () => {
  assert.deepEqual(parseDirections(DIRECTIONS), [
    { id: 'A', name: 'Night run', idea: 'The figure fills the right half. It is bold.' },
    { id: 'B', name: 'Field notes', idea: 'Type leads.' },
    { id: 'C', name: 'Trail map', idea: 'The map leads.' },
  ]);
  assert.throws(() => parseDirections(DIRECTIONS.replace('## B: Field notes', 'Field notes')), /## B: <name>/);
});

test('critic: sends a design back at most twice, and the person sees what is left', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    let word = 'CHANGES';
    const run = agent({ designer, 'reviewer-design': (req, normal) => (isCritic(req) ? verdict(req, word) : normal()) }, calls);
    await drive(repo, id, run);
    await approveJob(repo, id);
    let job = await drive(repo, id, run);
    assert.equal(job.stage, 'design-review', job.error);
    assert.deepEqual(work(calls), ['T1', 'critic', 'T1', 'critic', 'T1']);
    assert.match(calls.filter((c) => c.role === 'designer')[1].prompt, /## Corrections from the critic[\s\S]*menu gaps are uneven/);
    assert.match(calls.filter(isCritic)[1].prompt, /### Your earlier remarks[\s\S]*menu gaps are uneven/);
    assert.match(criticText(job.critic!), /back 2 times\. The last corrections were not checked again/);

    // The person asks for changes: the critic starts again, without its old remarks.
    word = 'PASS';
    await requestChanges(repo, id, 'bigger title');
    calls.length = 0;
    job = await drive(repo, id, run);
    assert.deepEqual([job.stage, ...work(calls)], ['design-review', 'T1', 'critic']);
    assert.deepEqual(fs.readdirSync(path.join(jobDir(repo, id), 'design', 'T1')).filter((f) => f.startsWith('critique')), ['critique-1.md']);
    assert.equal(criticText(job.critic!), 'passed this design');
    await approveJob(repo, id);
    assert.equal(loadJob(repo, id).stage, 'spec');
  }, { critic: true });
});

test('critic: knows the picked direction, but gets no orders for the designer', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const run = agent({ intake: intake('new'), designer, 'reviewer-design': (req) => verdict(req, 'PASS') }, calls);
    await drive(repo, id, run);
    await approveJob(repo, id);
    await drive(repo, id, run);
    await approveJob(repo, id, { pick: 'C' });
    await drive(repo, id, run);
    const prompt = calls.find(isCritic)!.prompt;
    assert.match(prompt, /C: Trail map[\s\S]*must keep its composition/);
    assert.doesNotMatch(prompt, /continue on a copy|application code for/);
  }, { critic: true, directions: true });
});

test('critic: one that cannot work never holds up a finished design', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const run = agent({ 'reviewer-design': (req) => write(req.outputPath!, 'I cannot see pictures.\n') }, calls);
    await drive(repo, id, run);
    await approveJob(repo, id);
    const job = await drive(repo, id, run);
    assert.equal(job.stage, 'design-review');
    assert.match(criticText(job.critic!), /^could not check this design: /);
    assert.equal(fs.existsSync(path.join(jobDir(repo, id), 'design', 'T1', 'critique-1.md')), false);
  }, { critic: true });
});

test('critic: a retry goes on with the critic, and above the token limit nothing more is corrected', async () => {
  await withRepo(async (repo, env) => {
    const file = path.join(repo, '.ds-factory', 'config.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('  tool:', '  max_tokens: 1000\n  tool:'));
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    let changeCode = true;
    const normal = agent({ 'reviewer-design': (req) => { if (changeCode) write(path.join(req.cwd, 'stray.txt'), 'x'); verdict(req, 'CHANGES'); } }, calls);
    const run = async (req: AgentRequest) => ({ ...(await normal(req)), usage: { tokens: 900 } });
    await drive(repo, id, run);
    await approveJob(repo, id);
    let job = await drive(repo, id, run);
    assert.deepEqual([job.stage, job.reason], ['needs-human', 'agent-violation']);
    changeCode = false;
    calls.length = 0;
    await retryJob(repo, id);
    job = await drive(repo, id, async (req) => ({ ...(await normal(req)), usage: { tokens: 1500 } }));
    // The finished design is not made again. The retry has a new limit, so one correction fits. It uses the limit up, so the second one does not follow.
    assert.deepEqual([job.stage, ...work(calls)], ['design-review', 'critic', 'T1', 'critic']);
    assert.match(criticText(job.critic!), /still open/);
  }, { critic: true });
});

test('references: the plan must say what to take from each picture', async () => {
  const plan = '## Summary\n- x\n\n## References\n- header.jpg (T1): the figure at two thirds\n\n## Tasks\ncards.png\n';
  assert.deepEqual(missingReferenceNotes(plan, ['header.jpg', 'mood/cards.png', 'README.md']), ['mood/cards.png']);
  assert.deepEqual(missingReferenceNotes('## Summary\n- x\n', ['notes.md']), []);
  assert.equal(missingReferenceNotes(plan, Array.from({ length: 20 }, (_, i) => `${i}.png`)).length, 0, 'many pictures: only the used ones');
  await withRepo(async (repo, env) => {
    write(path.join(repo, 'docs', 'references', 'header.png'), PNG);
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const run = agent({ planner: (req) => write(req.outputPath!, planWith({}, calls.filter((c) => c.role === 'planner').length > 1 ? '## References\n- header.png (T1): cards overlap the figure\n' : '')) }, calls);
    assert.equal((await drive(repo, id, run)).stage, 'plan-review');
    const planner = calls.filter((c) => c.role === 'planner');
    assert.equal(planner.length, 2);
    assert.match(planner[0].prompt, /one line about it in `## References`: header\.png/);
    assert.match(planner[1].prompt, /says nothing about: header\.png/);
    await approveJob(repo, id);
    await drive(repo, id, run);
    assert.match(calls.at(-1)!.prompt, /cards overlap the figure/);
  });
});

test('config: directions can be switched on and the critic off, and mistakes are named', async () => {
  await withRepo(async (repo) => {
    const file = path.join(repo, '.ds-factory', 'config.yaml'), yaml = fs.readFileSync(file, 'utf8');
    const read = (line: string) => { fs.writeFileSync(file, yaml.replace('  critic_rounds: 0', line)); return loadConfig(repo).design; };
    assert.deepEqual([read('  directions: true').directions, read('  critic_rounds: 1').critic_rounds], [true, 1]);
    assert.throws(() => read('  directions: maybe'), /design\.directions/);
    assert.throws(() => read('  critic_rounds: -1'), /design\.critic_rounds/);
  });
  const answers = defaultAnswers({ root: '.', setup: [], checks: [] });
  assert.match(renderConfig(answers), /^ {2}# directions: false [^\n]*\n {2}# critic_rounds: 2 /m);
  assert.match(renderConfig({ ...answers, design: { ...answers.design, directions: true, critic_rounds: 0 } }), /^ {2}directions: true [^\n]*\n {2}critic_rounds: 0 /m);
});

test('command line and dashboard: add a picture and pick a direction', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const run = agent({ intake: intake('new'), designer, planner: (req) => write(req.outputPath!, planWith({ artwork: [HERO], icons: 'lucide', effect: EFFECT })) });
    await drive(repo, id, run);
    const out: string[] = [];
    const cli = async (...args: string[]): Promise<number> => {
      const before = process.cwd();
      process.chdir(repo);
      try { return await runCli(args, { out: (l) => out.push(l), err: (l) => out.push(l) }); } finally { process.chdir(before); }
    };
    assert.equal(await cli('artwork', id), 0);
    assert.match(out.join('\n'), /hero-figure \(1200x1400\): A raccoon that sprints - missing/);
    assert.equal(await cli('status', id), 0);
    assert.match(out.join('\n'), /icons: Lucide\n {2}effect: behind the headline on \/ - warm amber/);
    assert.doesNotMatch(out.join('\n'), /all steps are counted/, 'no tokens were reported');
    saveJob(repo, { ...loadJob(repo, id), metrics: [{ ...loadJob(repo, id).metrics[0], tokens: 2_363_900 }] });
    assert.equal(await cli('status', id), 0);
    assert.match(out.join('\n'), /tokens: 2,363,900\n {4}Every step sends the conversation again, and all steps are counted here/);
    const h = await startDashboard(repo, 0, { token: 'secret' });
    try {
      const base = `http://127.0.0.1:${h.port}/api/jobs/${id}`;
      const send = (body: Buffer, token = 'secret') => fetch(`${base}/artwork/hero-figure`, { method: 'POST', body: new Uint8Array(body), headers: { 'x-ds-factory-token': token } });
      const detail = async (): Promise<any> => (await fetch(base)).json();
      assert.equal((await send(PNG, 'wrong')).status, 403);
      assert.match(((await (await send(Buffer.from('text'))).json()) as { error: string }).error, /not a PNG/);
      assert.equal((await detail()).artwork[0].url, undefined);
      assert.deepEqual((await detail()).look, { icons: 'Lucide', effect: EFFECT });
      assert.equal((await send(PNG)).status, 200);
      const [picture] = (await detail()).artwork;
      assert.equal(picture.by, 'you');
      assert.equal((await fetch(`http://127.0.0.1:${h.port}${picture.url}`)).headers.get('content-type'), 'image/png');
      await approveJob(repo, id);
      await drive(repo, id, run);
      const now = await detail();
      assert.deepEqual(now.directions.map((d: { id: string }) => d.id), ['A', 'B', 'C']);
      const res = await fetch(`${base}/approve`, { method: 'POST', body: JSON.stringify({ pick: 'C' }), headers: { 'x-ds-factory-token': 'secret' } });
      assert.equal(res.status, 200);
      assert.equal(loadJob(repo, id).direction?.name, 'Trail map');
    } finally {
      await h.close();
    }
  }, { directions: true });
});

test('references: a folder with a brief is only for the jobs of that brief', async () => {
  const files = ['brand/logo.png', 'inspiration/a.jpg', 'landing/brief.md', 'landing/hero.jpg', 'landing/old/b.png', 'pricing/brief.md', 'pricing/table.png', 'notes.md'];
  const shared = ['brand/logo.png', 'inspiration/a.jpg', 'notes.md'];
  assert.deepEqual(jobReferences(files), shared);
  assert.deepEqual(jobReferences(files, 'landing'), ['brand/logo.png', 'inspiration/a.jpg', 'landing/hero.jpg', 'landing/old/b.png', 'notes.md']);
  await withRepo(async (repo) => {
    const refs = path.join(repo, 'docs', 'references');
    const at = (rel: string): string => path.join(refs, rel);
    for (const name of ['landing', 'pricing']) {
      write(at(`${name}/brief.md`), `# A ${name} page\n`);
      write(at(`${name}/${name}.png`), PNG);
    }
    write(at('other/text.md'), '# x\n');
    write(path.join(repo, 'brief.md'), '# x\n');
    assert.equal(folderOfBrief(repo, path.join(repo, 'brief.md')), undefined);
    assert.throws(() => folderOfBrief(repo, at('other/text.md')), /Name the brief "brief\.md"/);

    const { id, references } = createBriefJob(repo, path.join('docs', 'references', 'landing', 'brief.md'));
    assert.equal(references, 'landing');
    const calls: AgentRequest[] = [];
    await drive(repo, id, agent({}, calls));
    const planner = calls.find((c) => c.role === 'planner')!.prompt;
    assert.match(planner, /landing\/landing\.png/);
    assert.doesNotMatch(planner, /pricing\.png/);
  });
});
