import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import YAML from 'yaml';
import { initProject } from '../src/commands/init.js';
import { loadConfig, validateConfig } from '../src/core/config.js';
import { defaultAnswers, designFor, renderConfig, renderRules } from '../src/setup/render.js';
import { describeDetection, designConnected, recommendedAnswers, summarizeAnswers } from '../src/setup/answers.js';
import { answersFromConfig, diffLines, updateConfigText } from '../src/setup/reconfigure.js';
import { createBriefJob } from '../src/commands/brief.js';
import { projectFor } from '../src/core/stacks.js';
import { loadJob } from '../src/core/jobs.js';
import { acquireRunLock } from '../src/core/lock.js';
import { runDoctor } from '../src/commands/doctor.js';
import { clackOptions, clackPrompter, runWizard, WizardCancelled, type Choice, type Prompter, type WizardInput } from '../src/setup/wizard.js';
import type { Detection, HarnessDetection, ModelInfo, SetupAnswers, SetupFlags } from '../src/setup/types.js';
import { detectConfigured, detectHarness, detectProject, detectSetup, parseClaudeMcp, parseOpencodeMcp, type DetectDeps } from '../src/setup/detect.js';
import { runCli, type CliDeps } from '../src/cli.js';
import { spawnCommand } from '../src/adapters/process.js';
import { commitAll, createTestEnv, gitOk, initGit, type TestEnv } from './helpers.js';
import { isModelId, joinCatalogue, presetModels, visionCandidates, type Catalogue } from '../src/setup/models.js';

// ---------------------------------------------------------------------------
// Models and presets
// ---------------------------------------------------------------------------

function entry(vision: boolean, output: number | undefined, released: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tool_call: true,
    release_date: released,
    modalities: { input: vision ? ['text', 'image'] : ['text'], output: ['text'] },
    limit: { context: 200_000 },
    ...(output === undefined ? {} : { cost: { input: output / 5, output } }),
    ...extra,
  };
}

const CATALOGUE: Catalogue = {
  p: {
    models: {
      'free-old': entry(true, 0, '2026-01-01'),
      'free-new': entry(false, 0, '2026-06-01'),
      'low-b': entry(true, 5, '2026-05-01'),
      'low-a': entry(true, 5, '2026-05-01'),
      prem: entry(true, 5.01, '2026-05-01'),
      small: entry(true, 0, '2026-12-01', { limit: { context: 127_999 } }),
      notools: entry(true, 0, '2026-12-01', { tool_call: false }),
      gone: entry(true, 0, '2026-12-01', { status: 'deprecated' }),
      'org/nested': entry(true, undefined, '2026-12-01'),
    },
  },
};
const MODELS = joinCatalogue(Object.keys(CATALOGUE.p.models ?? {}).map((id) => `p/${id}`), CATALOGUE);

test('presets: newest eligible model in the price range, ties broken by id', () => {
  assert.deepEqual(presetModels(MODELS, 'p', 'free'), { fast: 'p/free-new', smart: 'p/free-new', vision: 'p/free-old' });
  assert.deepEqual(presetModels(MODELS, 'p', 'low'), { fast: 'p/low-a', smart: 'p/low-a', vision: 'p/low-a' });
  assert.equal(presetModels(MODELS, 'p', 'premium')?.smart, 'p/prem');
  assert.equal(presetModels(MODELS, 'other', 'free'), undefined);
});

test('presets: a price range without a vision model leaves vision out', () => {
  const textOnly = joinCatalogue(['p/free-new'], CATALOGUE);
  assert.deepEqual(presetModels(textOnly, 'p', 'free'), { fast: 'p/free-new', smart: 'p/free-new' });
});

test('catalogue join: nested ids and variants are found, missing ids stay unknown', () => {
  assert.equal(joinCatalogue(['p/org/nested'], CATALOGUE)[0].known, true);
  assert.equal(joinCatalogue(['p/low-a#high'], CATALOGUE)[0].known, true);
  assert.deepEqual(joinCatalogue(['p/missing'], CATALOGUE)[0], { id: 'p/missing', provider: 'p', known: false, eligible: false });
});

test('catalogue join: malformed entries count as not found', () => {
  const broken = { p: { models: { a: null, b: 'text', c: { modalities: 7, cost: 'free', limit: null } } }, q: null } as unknown as Catalogue;
  const [a, b, c, q] = joinCatalogue(['p/a', 'p/b', 'p/c', 'q/x'], broken);
  assert.deepEqual([a.known, b.known, q.known], [false, false, false]);
  assert.equal(c.vision, undefined);
  assert.equal(c.eligible, false);
});

test('vision candidates: known text-only models are left out, unknown ones stay', () => {
  const seen = visionCandidates(joinCatalogue(['p/free-new', 'p/free-old', 'p/missing'], CATALOGUE)).map((m) => m.id);
  assert.deepEqual(seen, ['p/free-old', 'p/missing']);
});

test('model ids: shell characters and leading dashes are refused', () => {
  for (const ok of ['haiku', 'p/a-1.5:free', 'p/org/m@1#high']) assert.equal(isModelId(ok), true, ok);
  for (const bad of ['', '-x', 'a b', 'a&b', 'a"b', 'a%b', 'a;b', 'a\n']) assert.equal(isModelId(bad), false, bad);
});

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/** Fake machine: `replies` maps "command args" to stdout; anything else fails. */
function fakeDeps(replies: Record<string, string>, opts: Partial<DetectDeps> = {}): { deps: DetectDeps; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      run: async (command, args) => {
        const line = [command, ...args].join(' ');
        calls.push(line);
        return replies[line];
      },
      exists: () => true,
      readText: () => undefined,
      ...opts,
    },
  };
}

const OPENCODE_REPLIES = {
  'opencode --version': 'opencode v2.2.6\n',
  'opencode models': 'p/low-a\np/free-new\n',
  'opencode mcp list': '✓ pencil  connected\r\n',
  'opencode debug paths': 'home       C:\\Users\\A B\ncache      C:\\Users\\A B\\.cache\\opencode\n',
};

test('detect: MCP lists of both harnesses are parsed', () => {
  assert.deepEqual(parseOpencodeMcp('✓ pencil  connected\r\n✗ figma  failed\r\n'), [
    { name: 'pencil', connected: true },
    { name: 'figma', connected: false },
  ]);
  assert.deepEqual(parseOpencodeMcp('\u001b[32m✓\u001b[0m pencil  \u001b[2mconnected\u001b[0m\n○ penpot  disconnected\n'), [
    { name: 'pencil', connected: true },
    { name: 'penpot', connected: false },
  ]);
  assert.deepEqual(parseOpencodeMcp(''), []);
  assert.deepEqual(
    parseClaudeMcp(
      'Checking MCP server health...\n\nplugin:x:figma: https://a.b/mcp (HTTP) - ✔ Connected\npenpot: npx penpot - ✘ Failed to connect\nn: https://n - ! Needs authentication\n',
    ),
    [
      { name: 'plugin:x:figma', connected: true },
      { name: 'penpot', connected: false },
      { name: 'n', connected: false },
    ],
  );
});

test('detect: a missing harness runs nothing', async () => {
  const { deps, calls } = fakeDeps({}, { exists: () => false });
  const found = await detectHarness('opencode', 'opencode', '.', deps);
  assert.equal(found.installed, false);
  assert.deepEqual(calls, []);
});

test('detect: failing commands become unknown', async () => {
  const { deps } = fakeDeps({});
  const found = await detectHarness('opencode', 'opencode', '.', deps);
  assert.deepEqual(found, { name: 'opencode', command: 'opencode', installed: true, models: [] });
});

test('detect: the local catalogue is enough when it has every model', async () => {
  let fetched = 0;
  let file = '';
  const { deps } = fakeDeps(OPENCODE_REPLIES, {
    readText: (f) => {
      file = f;
      return JSON.stringify(CATALOGUE);
    },
    fetchCatalogue: async () => {
      fetched++;
      return CATALOGUE;
    },
  });
  const found = await detectHarness('opencode', 'opencode', '.', deps);
  assert.equal(found.version, '2.2.6');
  assert.deepEqual(found.models.map((m) => [m.id, m.vision]), [['p/low-a', true], ['p/free-new', false]]);
  assert.deepEqual(found.mcp, [{ name: 'pencil', connected: true }]);
  assert.equal(file, path.join('C:\\Users\\A B\\.cache\\opencode', 'models.json'));
  assert.equal(fetched, 0);
});

test('detect: models missing from the local catalogue use the live one', async () => {
  let fetched = 0;
  const live = fakeDeps(OPENCODE_REPLIES, {
    readText: () => '{',
    fetchCatalogue: async () => {
      fetched++;
      return CATALOGUE;
    },
  });
  const found = await detectHarness('opencode', 'opencode', '.', live.deps);
  assert.equal(fetched, 1);
  assert.equal(found.models[0].outputPrice, 5);

  const offline = fakeDeps(OPENCODE_REPLIES, { fetchCatalogue: async () => undefined });
  const unknown = await detectHarness('opencode', 'opencode', '.', offline.deps);
  assert.deepEqual(unknown.models.map((m) => m.known), [false, false]);
});

test('detect: a live catalogue without a model does not erase local details', async () => {
  const { deps } = fakeDeps(OPENCODE_REPLIES, {
    readText: () => JSON.stringify({ p: { models: { 'low-a': CATALOGUE.p.models?.['low-a'] } } }),
    fetchCatalogue: async () => ({ p: { models: { 'free-new': CATALOGUE.p.models?.['free-new'] } } }),
  });
  const found = await detectHarness('opencode', 'opencode', '.', deps);
  assert.deepEqual(found.models.map((m) => m.known), [true, true]);
});

test('detect: OpenCode is asked until its MCP servers are listed and settled', async () => {
  // Seen with OpenCode 2.2.6 in a folder it does not know yet, in this order.
  const answers = ['No MCP servers configured\n', 'No MCP servers configured\n', '✓ pencil  connected\n○ penpot  pending\n', '✓ pencil  connected\n✓ penpot  connected\n'];
  const { deps } = fakeDeps({});
  const run = deps.run;
  deps.run = async (command, args, cwd) => (args[0] === 'mcp' ? answers.shift() : run(command, args, cwd));
  assert.deepEqual((await detectHarness('opencode', 'opencode', '.', deps)).mcp, [
    { name: 'pencil', connected: true },
    { name: 'penpot', connected: true },
  ]);
  assert.equal(answers.length, 0);
});

test('detect: asking OpenCode for MCP servers ends when nothing changes or an answer fails', async () => {
  const ask = async (answer: (call: number) => string | undefined): Promise<{ mcp: unknown; calls: number }> => {
    const { deps } = fakeDeps({});
    const run = deps.run;
    let calls = 0;
    deps.run = async (command, args, cwd) => (args[0] === 'mcp' ? answer(++calls) : run(command, args, cwd));
    return { mcp: (await detectHarness('opencode', 'opencode', '.', deps)).mcp, calls };
  };
  const [none, stuck, failed] = await Promise.all([
    ask(() => 'No MCP servers configured\n'),
    ask(() => '✓ pencil  connected\n○ penpot  pending\n'),
    ask((call) => (call === 1 ? 'No MCP servers configured\n' : undefined)),
  ]);
  assert.deepEqual(none, { mcp: [], calls: 6 });
  assert.deepEqual(stuck, { mcp: [{ name: 'pencil', connected: true }, { name: 'penpot', connected: false }], calls: 6 });
  assert.deepEqual(failed, { mcp: undefined, calls: 2 });
});

test('prompts: the hint is part of the label, so every choice shows it', () => {
  assert.deepEqual(clackOptions([{ value: 'a', label: 'Penpot', hint: 'connected' }, { value: 'b', label: 'Other' }]), [
    { value: 'a', label: 'Penpot: connected' },
    { value: 'b', label: 'Other' },
  ]);
});

test('detect: Claude Code offers its model aliases without prices', async () => {
  const { deps } = fakeDeps({ 'claude --version': '2.3.0 (Claude Code)\n', 'claude mcp list': 'figma: https://f - ✔ Connected\n' });
  const found = await detectHarness('claude-code', 'claude', '.', deps);
  assert.equal(found.version, '2.3.0');
  assert.deepEqual(found.models.map((m) => m.id), ['haiku', 'opus', 'sonnet']);
  assert.ok(found.models.every((m) => m.vision === true && m.outputPrice === undefined && !m.eligible));
  assert.deepEqual(found.mcp, [{ name: 'figma', connected: true }]);
});

test('detect: project rules are suggested from package.json', () => {
  const env = createTestEnv('ds-factory-detect-');
  try {
    const rulesFor = (deps: Record<string, string>): unknown => {
      fs.writeFileSync(path.join(env.root, 'package.json'), JSON.stringify({ dependencies: deps }));
      return detectProject(env.root).rules;
    };
    assert.deepEqual(detectProject(env.root).rules, {});
    assert.deepEqual(rulesFor({ next: '1', react: '1', tailwindcss: '1' }), {
      type: 'Web app',
      platforms: 'Responsive web',
      stack: 'Next.js',
      styling: 'Tailwind CSS',
    });
    assert.deepEqual(rulesFor({ expo: '1', react: '1' }), { type: 'Mobile app', platforms: 'iOS, Android', stack: 'Expo' });
    assert.equal((rulesFor({ electron: '1', react: '1', vite: '1' }) as { type: string }).type, 'Desktop app');
    assert.equal((rulesFor({ vite: '1', react: '1' }) as { stack: string }).stack, 'Vite, React');
    assert.deepEqual(rulesFor({ lodash: '1' }), {});
  } finally {
    env.cleanup();
  }
});

test('detect: the whole setup lists OpenCode, then Claude Code, and the project', async () => {
  const env = createTestEnv('ds-factory-detect-');
  try {
    const { deps } = fakeDeps(OPENCODE_REPLIES, { exists: (c) => c === 'opencode' });
    const found = await detectSetup(env.root, deps);
    assert.deepEqual(found.harnesses.map((h) => [h.name, h.installed]), [['opencode', true], ['claude-code', false]]);
    assert.deepEqual(found.project, { root: '.', setup: [], checks: [] });
    assert.ok(found.notes.some((n) => /No package\.json/.test(n)));
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const PROJECT = { root: '.', setup: ['npm ci'], checks: ['npm run lint', 'npm test'] };

function answersWith(patch: Partial<SetupAnswers> = {}): SetupAnswers {
  return {
    ...defaultAnswers(PROJECT),
    harnesses: [{ name: 'opencode', models: { fast: 'p/f', smart: 'p/s', vision: 'p/v' } }],
    ...patch,
  };
}
const parseConfig = (answers: SetupAnswers) => validateConfig(YAML.parse(renderConfig(answers)));
const CLAUDE_ANSWERS = { harnesses: [{ name: 'claude-code' as const, models: { fast: 'haiku', smart: 'opus', vision: 'opus' } }], defaultHarness: 'claude-code' as const };

test('render config: only selected harnesses, explicit mode and model aliases', () => {
  const config = parseConfig(answersWith());
  assert.deepEqual(Object.keys(config.harnesses), ['opencode']);
  assert.equal(config.harnesses.opencode.mode, 'session');
  assert.deepEqual(config.harnesses.opencode.models, { fast: 'p/f', smart: 'p/s', vision: 'p/v' });
  assert.match(renderConfig(answersWith({ mode: 'cli' })), /^ {4}mode: cli$/m);
});

test('render config: designer roles use the vision model', () => {
  const roles = Object.fromEntries(Object.entries(parseConfig(answersWith()).roles).map(([role, r]) => [role, r?.model]));
  assert.deepEqual(roles, {
    intake: 'fast',
    planner: 'smart',
    designer: 'vision',
    'spec-writer': 'smart',
    builder: 'smart',
    'reviewer-code': 'smart',
    'reviewer-design': 'vision',
    approver: 'smart',
  });
});

test('render config: Claude Code gets a permission mode only when it runs unattended', () => {
  assert.deepEqual(parseConfig(answersWith({ ...CLAUDE_ANSWERS, mode: 'cli' })).harnesses['claude-code'].extra_args, ['--permission-mode', 'auto']);
  assert.equal(parseConfig(answersWith({ ...CLAUDE_ANSWERS, mode: 'session' })).harnesses['claude-code'].extra_args, undefined);
});

test('render config: typed text survives YAML', () => {
  assert.equal(parseConfig(answersWith({ design: designFor('My "tool": #1') })).design.tool, 'My "tool": #1');
});

test('design tools: known names get their own notes', () => {
  assert.equal(designFor('ds-designer').tool, 'ds-designer');
  assert.doesNotMatch(designFor('ds-designer').notes, /MCP/);
  assert.equal(designFor('penpot').tool, 'Penpot');
  assert.equal(designFor('pencil').tool, 'Pencil (pen.dev)');
  assert.equal(designFor('pen.dev').tool, 'Pencil (pen.dev)');
  assert.equal(designFor('Sketch').tool, 'Sketch');
  assert.match(designFor('pencil').notes, /\.pen file/);
  assert.match(designFor('penpot').notes, /file link/);
  for (const name of ['pencil', 'penpot', 'Sketch']) assert.match(designFor(name).notes, /raster PNG\/JPG\/WebP previews/);
});

test('render rules: no blanks reach the agents', () => {
  const empty = renderRules({}, { root: '.', setup: [], checks: [] });
  assert.doesNotMatch(empty, /<fill/);
  assert.doesNotMatch(empty, /^- [^:\n]+:\s*$/m);
  assert.doesNotMatch(empty, /^## .*\n+(?=#|$(?![\s\S]))/m, 'no empty sections');
  const full = renderRules({ type: 'Web app', platforms: 'Responsive web', stack: 'Next.js', styling: 'Tailwind CSS' }, PROJECT);
  assert.match(full, /^- Project type: Web app$/m);
  assert.match(full, /^- Platforms: Responsive web$/m);
  assert.match(full, /^- Frontend tech stack: Next\.js$/m);
  assert.match(full, /^- Styling\/UI: Tailwind CSS$/m);
  assert.match(full, /^- Lint\/format\/typecheck commands: `npm run lint`, `npm test`$/m);
});

test('initProject: writes the given answers and keeps existing rules', async () => {
  const env = createTestEnv('ds-factory-answers-');
  try {
    await env.run(() => {
      const dir = path.join(env.root, 'app');
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs', 'rules.md'), 'mine\n');
      const answers = answersWith({ baseBranch: 'dev', delivery: 'auto', rules: { type: 'Web app' } });
      initProject(dir, { answers });
      const config = loadConfig(dir);
      assert.equal(config.base_branch, 'dev');
      assert.equal(config.delivery, 'auto');
      assert.deepEqual(config.project, PROJECT);
      assert.equal(config.harnesses.opencode.models.smart, 'p/s');
      assert.equal(fs.readFileSync(path.join(dir, 'docs', 'rules.md'), 'utf8'), 'mine\n');

      const other = path.join(env.root, 'other');
      initProject(other, { answers });
      assert.match(fs.readFileSync(path.join(other, 'docs', 'rules.md'), 'utf8'), /Project type: Web app/);
    });
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Recommended answers
// ---------------------------------------------------------------------------

function model(id: string, outputPrice: number | undefined, vision: boolean | undefined, released = '2026-01-01'): ModelInfo {
  return {
    id,
    provider: id.split('/')[0],
    known: vision !== undefined,
    eligible: outputPrice !== undefined,
    ...(vision === undefined ? {} : { vision }),
    ...(outputPrice === undefined ? {} : { inputPrice: outputPrice / 5, outputPrice }),
    released,
  };
}
const OPENCODE: HarnessDetection = {
  name: 'opencode',
  command: 'opencode',
  installed: true,
  version: '2.2.6',
  models: [
    model('alpha/free', 0, true),
    model('alpha/cheap', 2, true),
    model('opencode/free-text', 0, false, '2026-06-01'),
    model('opencode/free-eyes', 0, true),
    model('opencode/big', 20, true),
    model('opencode/mystery', undefined, undefined),
  ],
  mcp: [{ name: 'pencil', connected: true }],
};
const CLAUDE: HarnessDetection = {
  name: 'claude-code',
  command: 'claude',
  installed: true,
  version: '2.3.0',
  models: ['haiku', 'opus', 'sonnet'].map((id) => ({ id, provider: 'claude', known: true, vision: true, eligible: false })),
  mcp: [{ name: 'plugin:x:figma', connected: true }],
};
const absent = (h: HarnessDetection): HarnessDetection => ({ name: h.name, command: h.command, installed: false, models: [] });
const machine = (opencode: HarnessDetection, claude: HarnessDetection): Detection => ({ harnesses: [opencode, claude], project: PROJECT, rules: {}, notes: [] });
const withModels = (...models: ModelInfo[]): HarnessDetection => ({ ...OPENCODE, models });

test('recommended: the installed harness is used, OpenCode when both are', () => {
  const claude = recommendedAnswers(machine(absent(OPENCODE), CLAUDE), {}).answers;
  assert.equal(claude.defaultHarness, 'claude-code');
  assert.deepEqual(claude.harnesses, [{ name: 'claude-code', models: { fast: 'haiku', smart: 'opus', vision: 'opus' } }]);
  assert.equal(claude.design.tool, 'ds-designer');
  const both = recommendedAnswers(machine(OPENCODE, CLAUDE), {}).answers;
  assert.deepEqual(both.harnesses.map((h) => h.name), ['opencode']);
  assert.equal(both.mode, 'session');
  assert.equal(both.delivery, 'local');
});

test('recommended: no harness keeps placeholders and says which flag to pass', () => {
  const { answers, warnings } = recommendedAnswers(machine(absent(OPENCODE), absent(CLAUDE)), { mode: 'cli' });
  assert.equal(answers.harnesses[0].models.smart, 'provider/smart-model');
  assert.ok(!recommendedAnswers(machine(absent(OPENCODE), absent(CLAUDE)), {}).warnings.some((w) => w.includes('--model-fast')), 'chat mode needs no ids');
  assert.ok(warnings.some((w) => w.includes('--model-fast')));
  assert.ok(warnings.some((w) => /not installed/.test(w)));
});

test('recommended: free models first, then low cost, never premium', () => {
  const pick = (...models: ModelInfo[]) => recommendedAnswers(machine(withModels(...models), CLAUDE), {}).answers.harnesses[0].models;
  assert.deepEqual(pick(...OPENCODE.models), { fast: 'opencode/free-text', smart: 'opencode/free-text', vision: 'opencode/free-eyes' });
  assert.equal(pick(model('zeta/free', 0, true), model('beta/free', 0, true)).smart, 'beta/free');
  assert.equal(pick(model('opencode/cheap', 3, true), model('zeta/free', 0, true)).smart, 'zeta/free');
  assert.equal(pick(model('opencode/big', 20, true), model('beta/cheap', 3, true)).smart, 'beta/cheap');
  assert.equal(pick(model('opencode/big', 20, true)).smart, 'provider/smart-model');
});

test('recommended: vision falls back to another provider, never to a higher price', () => {
  const pick = (...models: ModelInfo[]) => recommendedAnswers(machine(withModels(...models), CLAUDE), { mode: 'cli' });
  assert.equal(pick(model('opencode/a', 0, false), model('beta/v', 0, true)).answers.harnesses[0].models.vision, 'beta/v');
  const none = pick(model('opencode/a', 0, false), model('beta/v', 4, true));
  assert.equal(none.answers.harnesses[0].models.vision, 'provider/vision-model');
  assert.ok(none.warnings.some((w) => w.includes('--model-vision')));
  assert.equal(pick(model('opencode/a', 4, false), model('beta/v', 5, true)).answers.harnesses[0].models.vision, 'beta/v');
});

test('recommended: design tool is ds-designer, with a warning when it is missing or too old', () => {
  const tool = (dsDesigner: Detection['dsDesigner'], mcp: HarnessDetection['mcp'] = []) => recommendedAnswers({ ...machine({ ...OPENCODE, mcp }, CLAUDE), dsDesigner }, {});
  const ready = tool({ version: '0.6.1', missing: [] });
  assert.equal(ready.answers.design.tool, 'ds-designer');
  assert.deepEqual(ready.warnings, []);
  assert.deepEqual(tool(undefined).warnings, [], 'not checked is no problem');
  for (const [state, text] of [[{ missing: [] }, /not found/], [{ version: '0.5.0', missing: [] }, /0\.5\.0 is too old/], [{ version: '0.6.1', missing: ['No browser was found.'] }, /No browser was found\. Design/]] as const) {
    const off = tool({ ...state, missing: [...state.missing] }, [{ name: 'penpot', connected: true }]);
    assert.equal(off.answers.design.tool, 'ds-designer');
    assert.match(off.warnings[0], text);
    assert.match(off.warnings[0], /Design tasks will stop until this is fixed\./);
    assert.match(off.warnings[1], /Penpot is connected\. To use it instead of ds-designer, pass --design-tool penpot\./);
  }
});

test('recommended: a chosen MCP design tool warns when it is not connected or could not be checked', () => {
  const warnings = (mcp: HarnessDetection['mcp']) => recommendedAnswers(machine({ ...OPENCODE, mcp }, CLAUDE), { designTool: 'penpot' }).warnings;
  assert.deepEqual(warnings([{ name: 'penpot', connected: true }]), []);
  assert.match(warnings([{ name: 'penpot', connected: false }]).join(), /Penpot is not connected in OpenCode\. Design tasks will stop until it is connected\./);
  assert.match(warnings(undefined).join(), /Penpot could not be checked in OpenCode/);
});

test('recommended: flags override detected values', () => {
  const flags: SetupFlags = {
    harness: 'claude-code',
    mode: 'session',
    modelFast: 'a',
    modelSmart: 'b',
    modelVision: 'c',
    designTool: 'penpot',
    delivery: 'github',
    base: 'dev',
  };
  const { answers } = recommendedAnswers(machine(OPENCODE, CLAUDE), flags);
  assert.deepEqual(answers.harnesses, [{ name: 'claude-code', models: { fast: 'a', smart: 'b', vision: 'c' } }]);
  assert.deepEqual(
    [answers.defaultHarness, answers.mode, answers.design.tool, answers.delivery, answers.baseBranch],
    ['claude-code', 'session', 'Penpot', 'github', 'dev'],
  );
});

test('summaries: detection and answers name what matters', () => {
  const found = describeDetection(machine(OPENCODE, absent(CLAUDE))).join('\n');
  assert.match(found, /OpenCode 2\.2\.6, 6 models, pencil connected/);
  assert.match(found, /Claude Code not found/);
  assert.match(describeDetection(machine({ ...OPENCODE, models: [], mcp: undefined }, CLAUDE)).join('\n'), /models could not be listed, MCP servers could not be checked/);
  assert.match(describeDetection({ ...machine(OPENCODE, CLAUDE), dsDesigner: { version: '0.6.1', missing: [] } }).join('\n'), /^ds-designer 0\.6\.1$/m);
  assert.match(describeDetection({ ...machine(OPENCODE, CLAUDE), dsDesigner: { missing: [] } }).join('\n'), /^ds-designer not found$/m);
  const text = summarizeAnswers(answersWith({ ...CLAUDE_ANSWERS, mode: 'cli' }));
  for (const part of ['opus', 'haiku', '--permission-mode auto', 'ds-designer', 'local', 'npm run lint']) assert.ok(text.includes(part), part);
  const chat = summarizeAnswers(answersWith(CLAUDE_ANSWERS));
  assert.match(chat, /you run them in your chat \(its model does the work\)/);
  assert.doesNotMatch(chat, /opus|haiku/, 'chat mode names no models');
});

// ---------------------------------------------------------------------------
// Wizard
// ---------------------------------------------------------------------------

interface Asked {
  message: string;
  choices: Choice<string>[];
}

/** Answers by a part of the message, in order; anything else takes the initial value. */
function scripted(script: Array<[RegExp, string]> = [], cancelAt = Infinity): { ui: Prompter; asked: Asked[]; notes: string[] } {
  const asked: Asked[] = [];
  const notes: string[] = [];
  const left = [...script];
  const answer = (message: string, choices: Choice<string>[], initial: string | undefined): string => {
    asked.push({ message, choices });
    if (asked.length === cancelAt) throw new WizardCancelled();
    const i = left.findIndex(([re]) => re.test(message));
    const value = i >= 0 ? left.splice(i, 1)[0][1] : (initial ?? choices[0]?.value ?? '');
    if (choices.length > 0) assert.ok(choices.some((c) => c.value === value), `"${value}" is not offered for "${message}"`);
    return value;
  };
  const choose = async <T extends string>(o: { message: string; choices: Choice<T>[]; initial?: T }): Promise<T> =>
    answer(o.message, o.choices, o.initial) as T;
  return {
    asked,
    notes,
    ui: {
      select: choose,
      search: choose,
      text: async (o) => {
        const value = answer(o.message, [], o.initial);
        assert.equal(o.validate?.(value), undefined, `"${value}" is refused for "${o.message}"`);
        return value;
      },
      note: (message) => void notes.push(message),
    },
  };
}

/** With mode cli, so that the model questions are asked. */
function wizardInput(patch: Partial<WizardInput> = {}): WizardInput {
  const detection = patch.detection ?? machine(OPENCODE, CLAUDE);
  const flags = patch.flags ?? {};
  return {
    detection,
    flags,
    initial: { ...recommendedAnswers(detection, flags).answers, mode: 'cli' },
    askRules: true,
    gitAuthorSet: true,
    githubProblems: () => [],
    validateBase: () => undefined,
    reviewText: summarizeAnswers,
    ...patch,
  };
}

test('prompts: a search without a match offers to type the id, and never answers undefined', async () => {
  const search = async (choices: Choice<string>[], keys: string[]): Promise<string> => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
    output.resume();
    const answer = clackPrompter({ input, output } as never).search({ message: 'Model', choices });
    for (const key of keys) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      input.write(key);
    }
    return answer;
  };
  const models = [{ value: 'a/one', label: 'a/one' }, { value: 'a/two', label: 'a/two' }];
  assert.equal(await search([...models, { value: '', label: 'Type a model id' }], ['nothing-like-it', '\r']), '');
  assert.equal(await search([...models, { value: '', label: 'Type a model id' }], ['two', '\r']), 'a/two');
  // Without the "type" choice, Enter is refused until something matches.
  assert.equal(await search(models, ['x', '\r', '\x7f', 'two', '\r']), 'a/two');
});

test('detect: a command that leaves a background process behind does not block for ever', async () => {
  const code = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 25000)'], { detached: true, stdio: 'inherit', windowsHide: true }); console.log(c.pid); c.unref();";
  const started = Date.now();
  const result = await spawnCommand(process.execPath, ['-e', code], { cwd: process.cwd(), timeoutMs: 1500 });
  try {
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 15_000);
  } finally {
    process.kill(Number(result.stdout.trim()));
  }
});

test('wizard: reconfigure keeps the design tool and its notes when the harness changes', async () => {
  const design = { tool: 'Penpot', notes: 'my notes' };
  const input = wizardInput();
  input.initial = { ...input.initial, design };
  const answers = await runWizard(input, scripted([[/1\/6 Harness/, 'claude-code']]).ui);
  assert.equal(answers?.defaultHarness, 'claude-code');
  assert.deepEqual(answers?.design, design);
});

test('wizard: accepting every suggestion returns the suggestions', async () => {
  for (const detection of [machine(OPENCODE, CLAUDE), machine(absent(OPENCODE), CLAUDE), machine(absent(OPENCODE), absent(CLAUDE)), machine(withModels(), CLAUDE)]) {
    const input = wizardInput({ detection });
    assert.deepEqual(await runWizard(input, scripted().ui), input.initial);
  }
});

test('wizard: flags remove their questions', async () => {
  const flags: SetupFlags = {
    harness: 'opencode', mode: 'cli', modelFast: 'x/a', modelSmart: 'x/b', modelVision: 'x/c', designTool: 'figma', delivery: 'local', base: 'auto',
  };
  const { ui, asked } = scripted();
  const answers = await runWizard(wizardInput({ flags }), ui);
  assert.deepEqual(answers?.harnesses[0].models, { fast: 'x/a', smart: 'x/b', vision: 'x/c' });
  assert.deepEqual(asked.map((a) => a.message).filter((m) => !/^(5\/6|Review)/.test(m)), []);
});

test('wizard: one model flag asks only for the other two', async () => {
  const { ui, asked } = scripted();
  const answers = await runWizard(wizardInput({ flags: { modelSmart: 'x/b' } }), ui);
  assert.equal(answers?.harnesses[0].models.smart, 'x/b');
  assert.deepEqual(asked.filter((a) => /^3\/6/.test(a.message)).map((a) => /(fast|smart|vision) model/.exec(a.message)?.[1]), ['fast', 'vision']);
});

test('wizard: explains what unattended and chat mode mean', async () => {
  const cli = scripted();
  await runWizard(wizardInput(), cli.ui);
  const notes = cli.notes.join('\n');
  for (const part of ['without asking for each permission', 'your user account', 'paid models', 'model selected in that chat does the work']) {
    assert.ok(notes.includes(part), part);
  }
  assert.doesNotMatch(notes, /Nothing to choose here/);
  const session = scripted([[/^2\/6/, 'session']]);
  assert.equal((await runWizard(wizardInput(), session.ui))?.mode, 'session');
  assert.match(session.notes.join('\n'), /Nothing to choose here/);
  assert.ok(!session.asked.some((a) => /^3\/6/.test(a.message)), 'chat mode asks for no models');
  assert.deepEqual(session.asked.find((a) => /^2\/6/.test(a.message))?.choices.map((c) => [c.value, c.hint]), [['session', 'recommended'], ['cli', undefined]]);
});

test('wizard: presets show ids and prices, and empty ones are hidden', async () => {
  const { ui, asked, notes } = scripted([[/provider/, 'alpha'], [/^3\/6 Models/, 'low']]);
  const answers = await runWizard(wizardInput(), ui);
  assert.deepEqual(answers?.harnesses[0].models, { fast: 'alpha/cheap', smart: 'alpha/cheap', vision: 'alpha/cheap' });
  const presets = asked.find((a) => /^3\/6 Models/.test(a.message))?.choices ?? [];
  assert.ok(!presets.some((c) => c.value === 'premium'));
  assert.match(presets.find((c) => c.value === 'low')?.hint ?? '', /alpha\/cheap.*\$0\.4.*\$2/);
  assert.match(notes.join('\n'), /Free models may use your prompts for training/);
  assert.match(notes.join('\n'), /subscription may bill differently/);
});

test('wizard: a single provider is not asked about', async () => {
  const { ui, asked } = scripted();
  await runWizard(wizardInput({ detection: machine(withModels(model('a/x', 0, true)), CLAUDE) }), ui);
  assert.ok(!asked.some((a) => /provider/.test(a.message)));
});

test('wizard: a preset without a vision model asks for one', async () => {
  const detection = machine(withModels(model('a/text', 0, false), model('a/eyes', 9, true)), CLAUDE);
  const { ui, asked } = scripted([[/vision model/, 'a/eyes']]);
  const answers = await runWizard(wizardInput({ detection }), ui);
  assert.deepEqual(answers?.harnesses[0].models, { fast: 'a/text', smart: 'a/text', vision: 'a/eyes' });
  assert.equal(asked.filter((a) => /vision model/.test(a.message)).length, 1);
});

test('wizard: picking each model hides text-only models from vision', async () => {
  const { ui, asked } = scripted([[/^3\/6 Models/, 'pick'], [/fast model/, 'alpha/free'], [/smart model/, 'opencode/big'], [/vision model/, 'opencode/mystery']]);
  const answers = await runWizard(wizardInput(), ui);
  assert.deepEqual(answers?.harnesses[0].models, { fast: 'alpha/free', smart: 'opencode/big', vision: 'opencode/mystery' });
  const vision = asked.find((a) => /vision model/.test(a.message))?.choices ?? [];
  assert.ok(!vision.some((c) => c.value === 'opencode/free-text'));
  assert.match(vision.find((c) => c.value === 'opencode/mystery')?.hint ?? '', /vision support unknown/);
});

test('wizard: a model id can be typed, and unsafe ids are refused', async () => {
  const typed = scripted([[/^3\/6 Models/, 'pick'], [/smart model/, ''], [/Type the smart model id/, 'my/own']]);
  assert.equal((await runWizard(wizardInput(), typed.ui))?.harnesses[0].models.smart, 'my/own');
  const unsafe = scripted([[/^3\/6 Models/, 'pick'], [/smart model/, ''], [/Type the smart model id/, 'a&b']]);
  await assert.rejects(runWizard(wizardInput(), unsafe.ui), /is refused/);
});

test('wizard: both harnesses can be set up, with one default', async () => {
  const { ui } = scripted([[/^1\/6 Harness/, 'both'], [/default/, 'claude-code']]);
  const answers = await runWizard(wizardInput(), ui);
  assert.deepEqual(answers?.harnesses.map((h) => h.name), ['opencode', 'claude-code']);
  assert.equal(answers?.defaultHarness, 'claude-code');
  assert.equal(answers?.harnesses[1].models.smart, 'opus');
});

test('wizard: changing the harness updates the models and keeps ds-designer', async () => {
  const answers = await runWizard(wizardInput(), scripted([[/^1\/6 Harness/, 'claude-code']]).ui);
  assert.deepEqual(answers?.harnesses, [{ name: 'claude-code', models: { fast: 'haiku', smart: 'opus', vision: 'opus' } }]);
  assert.equal(answers?.design.tool, 'ds-designer');
});

test('wizard: design tools can be typed or picked while disconnected', async () => {
  const picked = scripted([[/^4\/6 Design/, 'Penpot']]);
  assert.equal((await runWizard(wizardInput(), picked.ui))?.design.tool, 'Penpot');
  assert.match(picked.notes.join('\n'), /design tasks will stop until it is connected/i);
  const typed = scripted([[/^4\/6 Design/, ''], [/Name of the design tool/, 'Sketch']]);
  assert.equal((await runWizard(wizardInput(), typed.ui))?.design.tool, 'Sketch');
});

test('wizard: project commands and rules can be edited', async () => {
  const { ui, asked } = scripted([
    [/^5\/6 Project commands/, 'edit'],
    [/Setup commands/, 'npm ci; npm run gen ;'],
    [/Check commands/, ''],
    [/Dev server command/, 'npm start -- {port}'],
    [/Platforms/, 'Kiosk'],
    [/Styling/, ' '],
  ]);
  const answers = await runWizard(wizardInput(), ui);
  assert.deepEqual(answers?.project, {
    root: '.',
    setup: ['npm ci', 'npm run gen'],
    checks: [],
    dev: { command: 'npm start -- {port}', url: 'http://localhost:{port}' },
  });
  assert.deepEqual(answers?.rules, { platforms: 'Kiosk' });
  assert.ok(!asked.some((a) => /What (are you building|is this project)/.test(a.message)), 'the type is asked only when a project is set up');
  await assert.rejects(runWizard(wizardInput(), scripted([[/^5\/6 Project commands/, 'edit'], [/Dev server command/, 'npm start']]).ui), /is refused/);
  const kept = scripted();
  await runWizard(wizardInput({ askRules: false }), kept.ui);
  assert.ok(!kept.asked.some((a) => /Platforms/.test(a.message)));
});

/** The questions about the type and the technology, without their number. */
const typeQuestions = (asked: Array<{ message: string }>): string[] => asked.flatMap((a) => /^5\/6 (What[^?]*|Which (?:technology|Blazor)[^?]*)\?/.exec(a.message)?.[1] ?? []);
const fresh = (flags: SetupFlags = {}): WizardInput => {
  const detection = { ...machine(OPENCODE, CLAUDE), project: projectFor('react-vite', 'web-app') };
  return wizardInput({ detection, flags, ask: 'new' });
};

test('wizard: a new project is asked for its type and its technology', async () => {
  const site = scripted([[/What are you building/, 'website'], [/Which technology/, 'nextjs']]);
  const answers = await runWizard(fresh(), site.ui);
  assert.deepEqual(answers?.project, projectFor('nextjs', 'website'));
  assert.deepEqual([answers?.rules.type, answers?.rules.platforms, answers?.rules.stack], ['Website', 'Responsive web', 'Next.js, TypeScript']);
  assert.deepEqual(typeQuestions(site.asked), ['What are you building', 'Which technology']);
  const offered = site.asked.find((a) => /Which technology/.test(a.message))?.choices ?? [];
  assert.deepEqual(offered.map((c) => c.value), ['nextjs', 'react-vite', 'blazor']);
  assert.match(offered[0].hint ?? '', /recommended/);

  const blazor = scripted([[/Which technology/, 'blazor'], [/Which Blazor/, 'blazor-wasm']]);
  assert.deepEqual((await runWizard(fresh(), blazor.ui))?.project, projectFor('blazor-wasm', 'web-app'));
  assert.deepEqual(typeQuestions(blazor.asked), ['What are you building', 'Which technology', 'Which Blazor']);

  const mobile = scripted([[/What are you building/, 'mobile-app']]);
  assert.deepEqual((await runWizard(fresh(), mobile.ui))?.project, projectFor('flutter', 'mobile-app'));
  assert.deepEqual(typeQuestions(mobile.asked), ['What are you building']);
});

test('wizard: an existing project keeps its technology and its commands, and only its type is asked', async () => {
  const project = { ...projectFor('react-vite', 'web-app'), checks: ['npm test'] };
  const existing = (p: typeof project, flags: SetupFlags = {}): WizardInput => wizardInput({ detection: { ...machine(OPENCODE, CLAUDE), project: p }, ask: 'existing', flags });
  const web = scripted([[/What is this project/, 'website']]);
  const answers = await runWizard(existing(project), web.ui);
  assert.deepEqual(answers?.project, { ...project, type: 'website' });
  assert.equal(answers?.rules.type, 'Website');
  assert.deepEqual(typeQuestions(web.asked), ['What is this project']);
  assert.deepEqual(web.asked.find((a) => /What is this project/.test(a.message))?.choices.map((c) => c.value), ['website', 'web-app']);

  const flutter = scripted();
  assert.deepEqual((await runWizard(existing(projectFor('flutter', 'mobile-app')), flutter.ui))?.project, projectFor('flutter', 'mobile-app'));
  assert.deepEqual(typeQuestions(flutter.asked), []);
  const flagged = scripted();
  await runWizard(existing(project, { type: 'web-app' }), flagged.ui);
  assert.deepEqual(typeQuestions(flagged.asked), []);

  // An unknown technology: nothing has to fit.
  const plain = { root: '.', setup: [], checks: [] };
  const other = scripted();
  assert.deepEqual((await runWizard(existing(plain as never), other.ui))?.project, plain);
  assert.deepEqual(other.asked.find((a) => /What is this project/.test(a.message))?.choices.map((c) => c.value), ['website', 'web-app', 'mobile-app', 'other']);
});

test('wizard: GitHub without a git author offers only local or cancel', async () => {
  const local = scripted([[/^6\/6 Delivery/, 'github']]);
  const answers = await runWizard(wizardInput({ gitAuthorSet: false }), local.ui);
  assert.equal(answers?.delivery, 'local');
  assert.deepEqual(local.asked.find((a) => /git author/.test(a.message))?.choices.map((c) => c.label), ['Use local', 'Cancel setup']);
  const cancelled = scripted([[/^6\/6 Delivery/, 'github'], [/git author/, 'cancel']]);
  assert.equal(await runWizard(wizardInput({ gitAuthorSet: false }), cancelled.ui), undefined);
  const missing = scripted([[/^6\/6 Delivery/, 'github']]);
  assert.equal((await runWizard(wizardInput({ githubProblems: () => ['an "origin" remote'] }), missing.ui))?.delivery, 'github');
  assert.match(missing.notes.join('\n'), /an "origin" remote/);
});

test('wizard: changing one answer returns to the review', async () => {
  const { ui, asked } = scripted([[/^Review/, 'change'], [/Which answer/, 'delivery'], [/^6\/6 Base branch/, 'auto'], [/^6\/6 Base branch/, 'dev']]);
  const answers = await runWizard(wizardInput({ flags: { delivery: 'local' } }), ui);
  assert.equal(answers?.baseBranch, 'dev');
  const after = asked.slice(asked.findIndex((a) => /Which answer/.test(a.message)) + 1).map((a) => a.message);
  assert.equal(after.length, 3);
  assert.match(after[0], /^6\/6 Delivery/);
  assert.match(after[2], /^Review/);
});

test('wizard: cancelling any question returns nothing', async () => {
  const all = scripted([[/^3\/6 Models/, 'pick'], [/^5\/6 Project commands/, 'edit']]);
  await runWizard(wizardInput(), all.ui);
  assert.ok(all.asked.length >= 15);
  for (let i = 1; i <= all.asked.length; i++) {
    const at = scripted([[/^3\/6 Models/, 'pick'], [/^5\/6 Project commands/, 'edit']], i);
    assert.equal(await runWizard(wizardInput(), at.ui), undefined, `question ${i}`);
  }
  assert.equal(await runWizard(wizardInput(), scripted([[/^Review/, 'cancel']]).ui), undefined);
});

// ---------------------------------------------------------------------------
// init through the CLI
// ---------------------------------------------------------------------------

const READY = machine(OPENCODE, absent(CLAUDE));

async function cli(dir: string, args: string[], deps: CliDeps = {}): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, { detect: async () => structuredClone(READY), ...deps });
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    process.chdir(cwd);
  }
}

async function withDir(fn: (dir: string, env: TestEnv) => Promise<void>): Promise<void> {
  const env = createTestEnv('ds-factory-cli-init-');
  try {
    await env.run(async () => {
      const dir = path.join(env.root, 'app');
      fs.mkdirSync(dir);
      await fn(dir, env);
    });
  } finally {
    env.cleanup();
  }
}
const configFile = (dir: string): string => path.join(dir, '.ds-factory', 'config.yaml');

test('init --yes: writes the recommendations and says what will run', async () => {
  await withDir(async (dir) => {
    const res = await cli(dir, ['init', '--yes'], { prompter: scripted([[/./, 'never asked']]).ui });
    assert.equal(res.code, 0, res.err);
    const config = loadConfig(dir);
    assert.equal(config.harnesses.opencode.mode, 'session');
    for (const part of ['OpenCode 2.2.6', 'model that you select in that chat', '--mode cli']) assert.ok(res.out.includes(part), part);
    assert.equal(res.out.split('\n').at(-1), 'Next: npx ds-factory brief <file>');
    assert.doesNotMatch(res.out, /^\[OK/m);
    assert.match(res.out, /Doctor: OK|^\[(WARN|ERROR)/m);
  });
  await withDir(async (dir) => {
    const res = await cli(dir, ['init', '--yes', '--mode', 'cli']);
    assert.equal(res.code, 0, res.err);
    assert.equal(loadConfig(dir).harnesses.opencode.mode, 'cli');
    assert.equal(loadConfig(dir).harnesses.opencode.models.smart, 'opencode/free-text');
    for (const part of ['opencode/free-text', 'run unattended', '--mode session']) assert.ok(res.out.includes(part), part);
  });
});

const BOTH_TOOLS = [{ name: 'penpot', connected: true }, { name: 'pencil', connected: true }];
const twoTools = async (): Promise<Detection> => structuredClone(machine({ ...OPENCODE, mcp: BOTH_TOOLS }, absent(CLAUDE)));

test('init without a terminal: nothing is written, and each open question is listed with its flag', async () => {
  await withDir(async (dir) => {
    const res = await cli(dir, ['init'], { detect: twoTools });
    assert.equal(res.code, 1);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.match(res.out, /nothing was written/);
    for (const part of ['--mode', '--delivery', '--base', '--yes', 'PowerShell']) assert.ok(res.out.includes(part), part);
    assert.doesNotMatch(res.out, /--model-(fast|smart|vision)/, 'chat mode uses no model ids');
    assert.match(res.out, /--design-tool .*ds-designer \(recommended\), penpot \(connected\), pencil \(connected\)$/m);
    assert.doesNotMatch(res.out, /--harness/, 'only one harness is installed');

    const partly = await cli(dir, ['init', '--design-tool', 'penpot', '--mode', 'cli'], { detect: twoTools });
    assert.equal(partly.code, 1);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.doesNotMatch(partly.out, /^ {2}--(design-tool|mode) /m);
    assert.match(partly.out, /^ {2}--delivery /m);
    for (const part of ['--model-fast', '--model-smart', '--model-vision', 'opencode/free-text']) assert.ok(partly.out.includes(part), part);

    const both = await cli(dir, ['init'], { detect: async () => structuredClone(machine(OPENCODE, CLAUDE)) });
    assert.match(both.out, /^ {2}--harness .*opencode.*claude-code/m);
    const none = await cli(dir, ['init', '--mode', 'cli'], { detect: async () => structuredClone(machine(absent(OPENCODE), absent(CLAUDE))) });
    assert.match(none.out, /^ {2}--harness /m);
    assert.match(none.out, /could not be checked/);
    assert.doesNotMatch(none.out, /provider\/fast-model/, 'a placeholder is not a recommendation');
  });
});

test('init --yes: other connected design tools are named', async () => {
  await withDir(async (dir) => {
    const res = await cli(dir, ['init', '--yes'], { detect: twoTools });
    assert.equal(res.code, 0, res.err);
    assert.match(res.out, /Pencil \(pen\.dev\) is connected\. To use it instead of ds-designer, pass --design-tool pencil\./);
    assert.equal(loadConfig(dir).design.tool, 'ds-designer');
    const chosen = await cli(dir, ['init', '--reconfigure', '--yes', '--design-tool', 'pencil'], { detect: twoTools });
    assert.equal(chosen.code, 0, chosen.err);
    assert.equal(loadConfig(dir).design.tool, 'Pencil (pen.dev)');
  });
});

test('wizard: ds-designer comes first, then connected tools, and Figma is not offered', async () => {
  const input = wizardInput({ detection: machine({ ...OPENCODE, mcp: [{ name: 'figma', connected: true }, { name: 'pencil', connected: true }] }, absent(CLAUDE)) });
  let labels: string[] = [];
  const { ui } = scripted([]);
  await runWizard(input, {
    ...ui,
    select: (o) => {
      if (/^4\/6/.test(o.message)) labels = o.choices.map((c) => c.label);
      return ui.select(o);
    },
  });
  assert.deepEqual(labels, ['ds-designer', 'Pencil (pen.dev)', 'Penpot', 'Other']);
});

const ALL_FLAGS = ['--model-fast', 'p/f', '--model-smart', 'p/s', '--model-vision', 'p/v', '--delivery', 'local'];

test('init without a terminal: a flag for every question writes the files', async () => {
  await withDir(async (dir) => {
    const res = await cli(dir, ['init', '--mode', 'session', '--design-tool', 'penpot', '--base', 'dev', ...ALL_FLAGS]);
    assert.equal(res.code, 0, res.err);
    const config = loadConfig(dir);
    assert.deepEqual([config.harnesses.opencode.mode, config.design.tool, config.base_branch], ['session', 'Penpot', 'dev']);
    assert.equal(gitOk(dir, ['branch', '--show-current']).trim(), 'dev');
    assert.doesNotMatch(res.out, /run unattended/);
    assert.match(res.out, /Penpot is not connected/);
  });
});

test('init --new: the preset is used for commands and rules', async () => {
  await withDir(async (dir) => {
    const res = await cli(dir, ['init', '--new', '--yes']);
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(loadConfig(dir).project.checks, ['npm run lint', 'npm run build']);
    assert.deepEqual(loadConfig(dir).project, projectFor('react-vite', 'web-app'));
    assert.match(fs.readFileSync(path.join(dir, 'docs', 'rules.md'), 'utf8'), /React with Vite, TypeScript/);
  });
  for (const args of [['--type', 'mobile-app'], ['--stack', 'flutter']]) {
    await withDir(async (dir) => {
      const res = await cli(dir, ['init', '--new', '--yes', ...args]);
      assert.equal(res.code, 0, res.err);
      assert.deepEqual(loadConfig(dir).project, projectFor('flutter', 'mobile-app'));
    });
  }
  await withDir(async (dir) => {
    const open = await cli(dir, ['init', '--new']);
    assert.match(open.out, /^ {2}--type +web-app \(recommended\), website, mobile-app$/m);
    assert.match(open.out, /^ {2}--stack +react-vite \(recommended\), nextjs, blazor-web-app, blazor-wasm$/m);
    const typed = await cli(dir, ['init', '--new', '--type', 'mobile-app']);
    assert.doesNotMatch(typed.out, /^ {2}--(type|stack) /m);
  });
});

test('init: an existing project keeps its technology, and its type can be given', async () => {
  const detect = async (): Promise<Detection> => ({ ...structuredClone(READY), project: { ...projectFor('nextjs', 'web-app'), checks: ['npm test'] } });
  await withDir(async (dir) => {
    const open = await cli(dir, ['init'], { detect });
    assert.match(open.out, /^ {2}--type +web-app \(recommended\), website$/m);
    assert.doesNotMatch(open.out, /^ {2}--stack /m);
    const wrong = await cli(dir, ['init', '--yes', '--type', 'mobile-app'], { detect });
    assert.match(wrong.err, /nextjs is only for --type website or web-app/);
    assert.deepEqual(fs.readdirSync(dir), []);
    const res = await cli(dir, ['init', '--yes', '--type', 'website'], { detect });
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(loadConfig(dir).project, { ...projectFor('nextjs', 'website'), checks: ['npm test'] });
  });
});

test('init wizard: writing creates the config, cancelling leaves the folder empty', async () => {
  await withDir(async (dir) => {
    const cancelled = await cli(dir, ['init'], { prompter: scripted([[/^Review/, 'cancel']]).ui });
    assert.equal(cancelled.code, 1);
    assert.match(cancelled.out, /Nothing was written\./);
    assert.deepEqual(fs.readdirSync(dir), []);
    const written = await cli(dir, ['init'], { prompter: scripted([[/^6\/6 Base/, 'dev']]).ui });
    assert.equal(written.code, 0, written.err);
    assert.equal(loadConfig(dir).base_branch, 'dev');
  });
});

test('init with an existing config: nothing is asked or changed', async () => {
  await withDir(async (dir) => {
    await cli(dir, ['init', '--yes']);
    const before = fs.readFileSync(configFile(dir), 'utf8');
    const never = async (): Promise<never> => {
      throw new Error('detected');
    };
    const res = await cli(dir, ['init', '--model-smart', 'p/x'], { detect: never, prompter: scripted([], 1).ui });
    assert.equal(res.code, 0, res.err);
    assert.equal(fs.readFileSync(configFile(dir), 'utf8'), before);
    assert.match(res.out, /init --reconfigure/);
  });
});

test('init: bad flags and impossible choices fail before any question or write', async () => {
  await withDir(async (dir, env) => {
    const repo = path.join(env.root, 'repo');
    fs.mkdirSync(repo);
    initGit(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    commitAll(repo, 'chore: a');
    const cases: Array<[string, string[], RegExp]> = [
      [dir, ['--model-fast', 'a&b'], /--model-fast/],
      [dir, ['--harness', 'codex'], /--harness must be opencode or claude-code/],
      [dir, ['--mode', 'auto'], /--mode must be cli or session/],
      [dir, ['--design-tool', ' '], /--design-tool/],
      [dir, ['--new', '--stack', 'angular'], /Unsupported --stack/],
      [dir, ['--new', '--type', 'website', '--stack', 'flutter'], /flutter is only for --type mobile-app/],
      [dir, ['--type', 'game'], /--type must be website, web-app or mobile-app/],
      [dir, ['--stack', 'nextjs'], /--stack is only for --new/],
      [dir, ['--base', 'a..b'], /not a valid branch name/],
      [dir, ['--bogus'], /Unknown flag --bogus/],
      [repo, ['--base', 'nope'], /Base branch "nope" does not exist/],
    ];
    for (const [cwd, args, message] of cases) {
      const before = fs.readdirSync(cwd);
      const { ui, asked } = scripted();
      const res = await cli(cwd, ['init', ...args], { prompter: ui });
      assert.equal(res.code, 1, args.join(' '));
      assert.match(res.err, message);
      assert.equal(asked.length, 0);
      assert.deepEqual(fs.readdirSync(cwd), before);
    }
  });
});

test('init: agents cannot run it', async () => {
  await withDir(async (dir) => {
    process.env.DS_FACTORY_AGENT = '1';
    try {
      const res = await cli(dir, ['init', '--yes']);
      assert.equal(res.code, 1);
      assert.match(res.err, /cannot be run by an agent/);
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      delete process.env.DS_FACTORY_AGENT;
    }
  });
});

// ---------------------------------------------------------------------------
// init --reconfigure
// ---------------------------------------------------------------------------

const OLD_CONFIG = `# my own comment
project:
  root: "."
  setup: ["npm ci"]
  checks: []
design:
  tool: "pen.dev"
  notes: "my notes"
default_harness: opencode
harnesses:
  opencode:
    command: opencode
    extra_args: ["--agent", "build"]
    models:
      fast: "p/f" # cheap one
      smart: "p/s"
      cheap: "p/c"
  claude-code:
    command: claude
    models: { fast: haiku, smart: opus }
roles:
  planner: { model: cheap }
  designer: { model: smart }
  builder: { model: smart, harness: claude-code }
max_rounds: 5
my_key: kept
`;
const oldAnswers = (): SetupAnswers => answersFromConfig(validateConfig(YAML.parse(OLD_CONFIG)));

test('reconfigure: an old config is read, with the smart model as vision model', () => {
  const answers = oldAnswers();
  assert.equal(answers.mode, 'session');
  assert.deepEqual(answers.harnesses[0], { name: 'opencode', models: { fast: 'p/f', smart: 'p/s', vision: 'p/s' } });
  assert.deepEqual(answers.design, { tool: 'pen.dev', notes: 'my notes' });
  assert.deepEqual(answers.harnesses.map((h) => h.name), ['opencode', 'claude-code']);
});

test('reconfigure: the new default harness gets the chosen mode, whatever its own mode was', () => {
  const mixed = OLD_CONFIG.replace('    command: opencode\n', '    command: opencode\n    mode: cli\n');
  const answers = answersFromConfig(validateConfig(YAML.parse(mixed)));
  assert.equal(answers.mode, 'cli');
  const config = validateConfig(YAML.parse(updateConfigText(mixed, { ...answers, defaultHarness: 'claude-code' })));
  assert.equal(config.harnesses['claude-code'].mode, 'cli');
  // A setup mixed by hand is not touched when the answer stays the same.
  const same = YAML.parse(updateConfigText(mixed, { ...answers, baseBranch: 'dev' }));
  assert.equal(same.harnesses['claude-code'].mode, undefined);
});

test('reconfigure: comments, unknown keys and custom values survive', () => {
  const answers = oldAnswers();
  answers.harnesses[0].models.smart = 'p/new';
  const text = updateConfigText(OLD_CONFIG, answers);
  for (const part of ['# my own comment', '# cheap one', 'my_key: kept', 'max_rounds: 5']) assert.ok(text.includes(part), part);
  const config = validateConfig(YAML.parse(text));
  assert.equal(config.harnesses.opencode.models.smart, 'p/new');
  assert.equal(config.harnesses.opencode.models.cheap, 'p/c');
  assert.deepEqual(config.harnesses.opencode.extra_args, ['--agent', 'build']);
  assert.deepEqual(config.roles.planner, { model: 'cheap' });
  assert.deepEqual(config.roles.designer, { model: 'vision' });
  assert.deepEqual(config.roles.builder, { model: 'smart', harness: 'claude-code' });
});

test('reconfigure: removing a harness removes it from roles', () => {
  const answers = oldAnswers();
  answers.harnesses = answers.harnesses.slice(0, 1);
  const config = validateConfig(YAML.parse(updateConfigText(OLD_CONFIG, answers)));
  assert.deepEqual(Object.keys(config.harnesses), ['opencode']);
  assert.deepEqual(config.roles.builder, { model: 'smart' });
});

test('reconfigure: switching harness replaces aliases that no longer exist and lets Claude edit files', () => {
  const answers: SetupAnswers = { ...oldAnswers(), ...CLAUDE_ANSWERS, mode: 'cli' };
  const config = validateConfig(YAML.parse(updateConfigText(OLD_CONFIG, answers)));
  assert.equal(config.default_harness, 'claude-code');
  assert.deepEqual(config.roles.planner, { model: 'smart' });
  assert.equal(config.harnesses['claude-code'].mode, 'cli');
  assert.deepEqual(config.harnesses['claude-code'].extra_args, ['--permission-mode', 'auto']);
  assert.equal(config.harnesses['claude-code'].models.vision, 'opus');
});

test('reconfigure: project commands can be added and removed', () => {
  const dev = { command: 'npm start -- {port}', url: 'http://127.0.0.1:{port}' };
  const added = updateConfigText(OLD_CONFIG, { ...oldAnswers(), project: { root: '.', setup: [], checks: ['npm test'], dev } });
  assert.deepEqual(validateConfig(YAML.parse(added)).project, { root: '.', setup: [], checks: ['npm test'], dev });
  assert.equal(validateConfig(YAML.parse(updateConfigText(added, oldAnswers()))).project.dev, undefined);
});

test('reconfigure: the same answers change nothing', () => {
  for (const answers of [answersWith(), answersWith({ ...CLAUDE_ANSWERS, mode: 'session' })]) {
    const text = renderConfig(answers);
    assert.equal(updateConfigText(text, answersFromConfig(validateConfig(YAML.parse(text)))), text);
    assert.equal(updateConfigText(text.replaceAll('\n', '\r\n'), answers), text.replaceAll('\n', '\r\n'));
  }
});

test('reconfigure: adding a harness leaves the other lines alone', () => {
  const text = renderConfig(answersWith());
  const answers = answersWith();
  answers.harnesses.push(...CLAUDE_ANSWERS.harnesses);
  const diff = diffLines(text, updateConfigText(text, answers));
  assert.ok(diff.length >= 6 && diff.every((l) => l.startsWith('+ ')), diff.join('\n'));
});

test('reconfigure: a role keeps a model alias the user chose', () => {
  const text = renderConfig(answersWith()).replace('builder: { model: smart }', 'builder: { model: fast }').replace('designer: { model: vision }', 'designer: { model: smart }');
  const answers = answersFromConfig(validateConfig(YAML.parse(text)));
  answers.harnesses[0].models.smart = 'p/new';
  assert.deepEqual(diffLines(text, updateConfigText(text, answers)), ['-       smart: "p/s"', '+       smart: "p/new"']);
});

test('reconfigure: the diff lists changed lines only', () => {
  assert.deepEqual(diffLines('a\nb\nc\n', 'a\nB\nc\nd\n'), ['- b', '+ B', '+ d']);
  assert.deepEqual(diffLines('a\r\nb\r\n', 'a\r\nb\r\n'), []);
});

test('init --reconfigure: shows the diff first, and cancelling keeps the file', async () => {
  await withDir(async (dir) => {
    await cli(dir, ['init', '--yes', '--mode', 'cli']);
    const before = fs.readFileSync(configFile(dir), 'utf8');
    const script: Array<[RegExp, string]> = [[/provider/, 'alpha'], [/^3\/6 Models/, 'low']];
    const cancelled = scripted([...script, [/^Review/, 'cancel']]);
    const res = await cli(dir, ['init', '--reconfigure'], { prompter: cancelled.ui });
    assert.equal(res.code, 1);
    assert.match(cancelled.notes.at(-1) ?? '', /^\+ +smart: .*alpha\/cheap/m);
    assert.match(cancelled.notes.at(-1) ?? '', /^- +smart: .*opencode\/free-text/m);
    assert.equal(fs.readFileSync(configFile(dir), 'utf8'), before);
    assert.ok(!cancelled.asked.some((a) => /Project type/.test(a.message)), 'docs/rules.md exists');

    const written = await cli(dir, ['init', '--reconfigure'], { prompter: scripted(script).ui });
    assert.equal(written.code, 0, written.err);
    assert.equal(loadConfig(dir).harnesses.opencode.models.smart, 'alpha/cheap');
    assert.match(written.out, /Existing jobs keep the config they were created with/);
  });
});

test('init --reconfigure --yes: changes only what the flags name', async () => {
  await withDir(async (dir) => {
    fs.mkdirSync(path.join(dir, '.ds-factory'));
    initGit(dir);
    fs.writeFileSync(configFile(dir), OLD_CONFIG);
    const detect = async () => machine({ ...OPENCODE, installed: false, models: [] }, CLAUDE);
    const res = await cli(dir, ['init', '--reconfigure', '--yes', '--model-smart', 'p/x'], { detect });
    assert.equal(res.code, 0, res.err);
    const config = loadConfig(dir);
    assert.deepEqual(config.harnesses.opencode.models, { fast: 'p/f', smart: 'p/x', cheap: 'p/c', vision: 'p/s' });
    assert.deepEqual(config.design, { tool: 'pen.dev', notes: 'my notes' });
    assert.equal(config.harnesses.opencode.mode, 'session');
    assert.match(res.out, /Model ids count only with --mode cli/);

    const same = fs.readFileSync(configFile(dir), 'utf8');
    const again = await cli(dir, ['init', '--reconfigure', '--yes', '--model-smart', 'p/x'], { detect });
    assert.equal(again.code, 0);
    assert.match(again.out, /Nothing to change/);
    assert.equal(fs.readFileSync(configFile(dir), 'utf8'), same);

    const switched = await cli(dir, ['init', '--reconfigure', '--yes', '--harness', 'claude-code', '--mode', 'cli'], { detect });
    assert.equal(switched.code, 0, switched.err);
    assert.equal(loadConfig(dir).default_harness, 'claude-code');
    assert.equal(loadConfig(dir).harnesses['claude-code'].models.smart, 'opus');
  });
});

test('init --reconfigure: refused without a config, during a run, or for an unknown harness', async () => {
  await withDir(async (dir) => {
    const missing = await cli(dir, ['init', '--reconfigure', '--yes']);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /Run "ds-factory init" first/);
    assert.deepEqual(fs.readdirSync(dir), []);

    await cli(dir, ['init', '--yes']);
    assert.match((await cli(dir, ['init', '--reconfigure', '--new'])).err, /--new/);
    const before = fs.readFileSync(configFile(dir), 'utf8');
    const lock = acquireRunLock(dir);
    try {
      const { ui, asked } = scripted();
      const busy = await cli(dir, ['init', '--reconfigure', '--model-smart', 'p/x'], { prompter: ui });
      assert.equal(busy.code, 1);
      assert.match(busy.err, /already active/);
      assert.equal(asked.length, 0);
    } finally {
      lock.release();
    }
    assert.equal(fs.readFileSync(configFile(dir), 'utf8'), before);

    const custom = before.replace('default_harness: opencode', 'default_harness: my-opencode').replace('  opencode:\n', '  my-opencode:\n');
    fs.writeFileSync(configFile(dir), custom);
    const unknown = await cli(dir, ['init', '--reconfigure', '--yes']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /my-opencode.*edit \.ds-factory\/config\.yaml/i);
  });
});

test('init --reconfigure: stops when the file changed while questions were open', async () => {
  await withDir(async (dir) => {
    await cli(dir, ['init', '--yes', '--mode', 'cli']);
    const { ui } = scripted([[/^3\/6 Models/, 'pick'], [/smart model/, 'alpha/cheap']]);
    const select = ui.select;
    ui.select = async (o) => {
      if (/^Review/.test(o.message)) fs.appendFileSync(configFile(dir), '# edited elsewhere\n');
      return select(o);
    };
    const res = await cli(dir, ['init', '--reconfigure'], { prompter: ui });
    assert.equal(res.code, 1);
    assert.match(res.err, /changed while/);
    assert.match(fs.readFileSync(configFile(dir), 'utf8'), /# edited elsewhere/);
    assert.doesNotMatch(fs.readFileSync(configFile(dir), 'utf8'), /alpha\/cheap/);
  });
});

test('init --reconfigure: existing jobs keep their config', async () => {
  await withDir(async (dir) => {
    await cli(dir, ['init', '--yes']);
    fs.writeFileSync(path.join(dir, 'brief.md'), '# A page\n');
    const job = createBriefJob(dir, 'brief.md');
    const res = await cli(dir, ['init', '--reconfigure', '--yes', '--model-smart', 'p/x']);
    assert.equal(res.code, 0, res.err);
    assert.equal(loadJob(dir, job.id).config.harnesses.opencode.models.smart, 'opencode/free-text');
    assert.equal(loadConfig(dir).harnesses.opencode.models.smart, 'p/x');
  });
});

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

test('doctor: warns about text-only design models and disconnected design tools', async () => {
  await withDir(async (dir) => {
    await cli(dir, ['init', '--yes', '--mode', 'cli', '--model-vision', 'opencode/free-text', '--design-tool', 'pencil']);
    const check = (name: string, harness: HarnessDetection) => runDoctor(dir, [harness]).checks.find((c) => c.name === name);

    const vision = check('vision-models', OPENCODE);
    assert.equal(vision?.status, 'warn');
    assert.match(vision?.detail ?? '', /designer.*reviewer-design.*opencode\/free-text/);
    assert.equal(check('vision-models', withModels(model('opencode/free-text', 0, undefined))), undefined);
    assert.equal(check('vision-models', withModels()), undefined);

    assert.equal(check('design-tool', OPENCODE)?.status, 'ok');
    for (const mcp of [[], [{ name: 'pencil', connected: false }]]) {
      const tool = check('design-tool', { ...OPENCODE, mcp });
      assert.equal(tool?.status, 'warn');
      assert.match(tool?.detail ?? '', /Pencil \(pen\.dev\).*OpenCode/);
    }
    assert.equal(check('design-tool', { ...OPENCODE, mcp: undefined }), undefined);
    const errors = (r: ReturnType<typeof runDoctor>): string[] => r.checks.filter((c) => c.status === 'error').map((c) => c.name);
    assert.deepEqual(errors(runDoctor(dir, [{ ...OPENCODE, mcp: [] }])), errors(runDoctor(dir)), 'the new checks only warn');
    assert.ok(!runDoctor(dir).checks.some((c) => ['vision-models', 'design-tool'].includes(c.name)));

    await cli(dir, ['init', '--reconfigure', '--yes', '--mode', 'session']);
    assert.equal(check('vision-models', OPENCODE), undefined);
    assert.equal(check('design-tool', { ...OPENCODE, mcp: [] })?.status, 'warn', 'the chat needs the design tool too');
  });
});

test('doctor: the tool name of older configs is recognised as Pencil', () => {
  assert.equal(designConnected('pen.dev', { mcp: [{ name: 'pencil', connected: true }] }), true);
  assert.equal(designConnected('pen.dev', { mcp: [{ name: 'penpot', connected: true }] }), false);
});

test('doctor: problems say how to fix them, and the CLI passes on what it detected', async () => {
  await withDir(async (dir) => {
    const none = machine(absent(OPENCODE), absent(CLAUDE));
    await cli(dir, ['init', '--yes', '--mode', 'cli', '--design-tool', 'penpot'], { detect: async () => none });
    fs.writeFileSync(configFile(dir), fs.readFileSync(configFile(dir), 'utf8').replace('command: opencode', 'command: no-such-opencode'));
    const details = new Map(runDoctor(dir).checks.map((c) => [c.name, c.detail]));
    assert.match(details.get('harness:opencode') ?? '', /https:\/\/opencode\.ai\/docs\//);
    assert.match(details.get('models') ?? '', /ds-factory init --reconfigure/);
    const res = await cli(dir, ['doctor'], { detect: async () => machine({ ...OPENCODE, mcp: [] }, absent(CLAUDE)) });
    assert.match(res.out, /\[WARN \] design-tool/);
  });
});

test('doctor: harnesses are checked with their configured command and without the network', async () => {
  const { deps, calls } = fakeDeps({}, { fetchCatalogue: async () => assert.fail('network') });
  const config = validateConfig(YAML.parse(OLD_CONFIG.replace('command: opencode', 'command: my-opencode').replace('  claude-code:', '  other:').replace('harness: claude-code', 'harness: other')));
  const found = await detectConfigured(config, '.', deps);
  assert.deepEqual(found.map((h) => h.name), ['opencode']);
  assert.ok(calls.length > 0 && calls.every((c) => c.startsWith('my-opencode ')));
});
