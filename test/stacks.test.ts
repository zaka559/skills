// Project types and technologies: what is recognized, what a new project gets, and what the config may say.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { validateConfig } from '../src/core/config.js';
import { runDoctor } from '../src/commands/doctor.js';
import { approveJob, retryJob } from '../src/commands/actions.js';
import { runCli } from '../src/cli.js';
import { runFactory } from '../src/core/engine.js';
import { parsePlan } from '../src/core/contracts.js';
import { jobDir, loadJob } from '../src/core/jobs.js';
import { projectNotes } from '../src/core/projectNotes.js';
import { SKILL_BRIEFS } from '../src/core/skillBriefs.js';
import { packageRoot, skillsForRole, verifySkillPins } from '../src/core/skills.js';
import { findMissing, phoneStart, type ReadinessDeps } from '../src/core/readiness.js';
import { stageHint } from '../src/core/stageHint.js';
import { chooseNew, detectStack, projectFor, stackOf, STACKS, stacksFor, typesOf } from '../src/core/stacks.js';
import type { AgentRequest, Job, ProjectConfig, ProjectSection } from '../src/core/types.js';
import { detectProject } from '../src/setup/detect.js';
import { defaultAnswers, renderConfig } from '../src/setup/render.js';
import { agent, brief, roles, withRepo } from './agent.js';
import { commitAll, FIXTURES_DIR } from './helpers.js';
import { promptSnapshot } from './promptSnapshot.js';

/** A folder with these files, which is removed afterwards. */
function folder<T>(files: Record<string, string>, fn: (root: string) => T): T {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-factory-stack-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const pkg = (deps: string[], scripts: Record<string, string> = { dev: 'x', build: 'x' }): string =>
  JSON.stringify({ scripts, dependencies: Object.fromEntries(deps.map((d) => [d, '1'])) });
const csproj = (sdk: string): string => `<Project Sdk="${sdk}">\n</Project>\n`;
const WASM = csproj('Microsoft.NET.Sdk.BlazorWebAssembly');
const WEB = csproj('Microsoft.NET.Sdk.Web');
const SERVER = 'builder.Services.AddRazorComponents().AddInteractiveWebAssemblyComponents();\n';
const FLUTTER = 'name: shop\ndependencies:\n  flutter:\n    sdk: flutter\n';
const BLAZOR_ARGS = '--no-launch-profile -e ASPNETCORE_ENVIRONMENT=Development --urls http://127.0.0.1:{port}';

test('recognized: Next.js and React keep the commands of their package.json', () => {
  folder({ 'package.json': pkg(['next', 'react']) }, (root) => {
    const { project } = detectProject(root);
    assert.deepEqual(project, {
      root: '.', type: 'web-app', stack: 'nextjs', setup: ['npm install'], checks: ['npm run build'],
      dev: { command: 'npm run dev -- --port {port}', url: 'http://localhost:{port}' },
    });
  });
  folder({ 'package.json': pkg(['vite', 'react']) }, (root) => assert.equal(detectProject(root).project.stack, 'react-vite'));
});

test('recognized: Flutter, also beside a package.json for tools', () => {
  const files = { 'pubspec.yaml': FLUTTER, 'test/a_test.dart': '', 'android/build.gradle.kts': '', 'package.json': pkg(['husky'], { test: 'x' }) };
  folder(files, (root) => {
    const found = detectProject(root);
    assert.deepEqual(found.project, {
      root: '.', type: 'mobile-app', stack: 'flutter', setup: ['flutter pub get'],
      checks: ['flutter analyze --no-fatal-infos', 'flutter test', 'flutter build apk --debug'], dev: false,
    });
    assert.deepEqual(found.rules, { type: 'Mobile app', platforms: 'iOS, Android', stack: 'Flutter' });
    assert.ok(!found.notes.some((n) => /package\.json|dev/.test(n)), found.notes.join());
  });
  // Without tests or an Android folder, those commands would fail.
  folder({ 'pubspec.yaml': FLUTTER }, (root) => assert.deepEqual(detectStack(root)?.checks, ['flutter analyze --no-fatal-infos']));
  folder({ 'pubspec.yaml': 'name: tool\ndev_dependencies:\n  flutter_lints: 1.0.0\n' }, (root) => assert.equal(detectStack(root), undefined));
});

test('recognized: a Blazor Web App, although its .Client project looks like WebAssembly Standalone', () => {
  folder({ 'Shop.sln': '', 'Shop.Client/Shop.Client.csproj': WASM, 'Shop/Shop.csproj': WEB, 'Shop/Program.cs': SERVER, 'package.json': pkg(['tailwindcss'], {}) }, (root) => {
    const { project } = detectProject(root);
    assert.deepEqual(project, {
      root: '.', type: 'web-app', stack: 'blazor-web-app', setup: ['dotnet restore'], checks: ['dotnet build --no-restore'],
      dev: { command: `dotnet run --project Shop/Shop.csproj ${BLAZOR_ARGS}`, url: 'http://localhost:{port}' },
    });
  });
});

test('recognized: a Blazor Web App that adds its parts in another file, and no guess for a hosted one', () => {
  const client = { 'Shop.Client/Shop.Client.csproj': WASM };
  const server = '<Project Sdk="Microsoft.NET.Sdk.Web"><ProjectReference Include="..\\Shop.Client\\Shop.Client.csproj" /></Project>';
  folder({ ...client, 'Shop/Shop.csproj': server, 'Shop/Program.cs': 'builder.Services.AddShop();', 'Shop/Setup/Services.cs': SERVER }, (root) => assert.equal(detectStack(root)?.stack, 'blazor-web-app'));
  folder({ ...client, 'Shop/Shop.csproj': server, 'Shop/Program.cs': 'app.MapFallbackToFile("index.html");' }, (root) => assert.equal(detectStack(root), undefined));
});

test('recognized: a Blazor sample does not take over another web project, and another project at the root is not built instead', () => {
  folder({ 'package.json': pkg(['vue', 'vite']), 'samples/Blazor/Blazor.csproj': WASM }, (root) => assert.equal(detectStack(root), undefined));
  folder({ '_build.csproj': csproj('Microsoft.NET.Sdk'), 'src/Shop/Shop.csproj': WASM }, (root) => assert.deepEqual(detectStack(root)?.checks, ['dotnet build --no-restore src/Shop/Shop.csproj']));
});

test('recognized: Blazor WebAssembly Standalone, and its project file is named when the folder alone is not enough', () => {
  folder({ 'Shop.csproj': WASM }, (root) => {
    const found = detectStack(root);
    assert.equal(found?.stack, 'blazor-wasm');
    assert.deepEqual([found?.setup, found?.checks], [['dotnet restore'], ['dotnet build --no-restore']]);
    assert.equal(found?.dev && found.dev.command, `dotnet run ${BLAZOR_ARGS}`);
  });
  folder({ 'src/My Shop/Shop.csproj': WASM, 'src/My Shop/bin/Old.csproj': WEB }, (root) => {
    const found = detectStack(root);
    assert.deepEqual([found?.setup, found?.checks], [['dotnet restore "src/My Shop/Shop.csproj"'], ['dotnet build --no-restore "src/My Shop/Shop.csproj"']]);
    assert.equal(found?.dev && found.dev.command, `dotnet run --project "src/My Shop/Shop.csproj" ${BLAZOR_ARGS}`);
  });
  // A solution and a project in one folder: dotnet refuses to choose.
  folder({ 'Shop.sln': '', 'Shop.csproj': WASM }, (root) => assert.deepEqual(detectStack(root)?.setup, ['dotnet restore Shop.sln']));
});

test('not recognized: everything else works as before', () => {
  for (const deps of [['vue', 'vite'], ['expo', 'react'], ['electron', 'vite', 'react'], ['react-native', 'react']]) {
    folder({ 'package.json': pkg(deps) }, (root) => {
      const { project } = detectProject(root);
      assert.deepEqual([project.type, project.stack], [undefined, undefined], deps.join());
      assert.deepEqual(project.checks, ['npm run build']);
    });
  }
  folder({ 'Api/Api.csproj': WEB, 'Api/Program.cs': 'app.MapGet("/", () => 1);' }, (root) => assert.equal(detectStack(root), undefined));
});

test('new projects: each type has its technologies, the suggested one first', () => {
  assert.deepEqual(stacksFor('website').map((s) => s.id), ['nextjs', 'react-vite', 'blazor-web-app', 'blazor-wasm']);
  assert.deepEqual(stacksFor('web-app').map((s) => s.id), ['react-vite', 'nextjs', 'blazor-web-app', 'blazor-wasm']);
  assert.deepEqual(stacksFor('mobile-app').map((s) => s.id), ['flutter']);
  assert.deepEqual(chooseNew(), { type: 'web-app', stack: 'react-vite' });
  assert.deepEqual(chooseNew('website'), { type: 'website', stack: 'nextjs' });
  assert.deepEqual(chooseNew(undefined, 'flutter'), { type: 'mobile-app', stack: 'flutter' });
  assert.deepEqual(chooseNew(undefined, 'vite-react-ts'), { type: 'web-app', stack: 'react-vite' });
  assert.throws(() => chooseNew(undefined, 'angular'), /Unsupported --stack "angular".*react-vite, nextjs, blazor-web-app, blazor-wasm, flutter/);
  assert.throws(() => chooseNew('website', 'flutter'), /flutter is only for --type mobile-app/);
  assert.equal(stackOf('vite-react-ts')?.id, 'react-vite');
  const site = projectFor('blazor-web-app', 'website');
  assert.equal(site.dev && site.dev.command, `dotnet run --project Site/Site.csproj ${BLAZOR_ARGS}`);
  assert.equal(projectFor('flutter', 'mobile-app').dev, false);
});

test('config: type and technology are kept, and a wrong one is refused with the allowed values', () => {
  const read = (project: ProjectSection): ProjectSection => validateConfig(YAML.parse(renderConfig(defaultAnswers(project)))).project;
  for (const project of [projectFor('nextjs', 'website'), projectFor('flutter', 'mobile-app')]) assert.deepEqual(read(project), project);
  const plain = { root: '.', setup: [], checks: [] };
  assert.deepEqual(Object.keys(read(plain)), ['root', 'setup', 'checks']);
  assert.match(renderConfig(defaultAnswers(projectFor('flutter', 'mobile-app'))), /dev: false # looked at on an emulator or a phone/);
  assert.throws(() => read({ ...plain, type: 'game' as never }), /project\.type must be website, web-app or mobile-app/);
  assert.throws(() => read({ ...plain, stack: 'angular' as never }), /project\.stack must be one of react-vite, nextjs, blazor-web-app, blazor-wasm, flutter/);
  assert.throws(() => read({ ...plain, type: 'website', stack: 'flutter' }), /project\.stack flutter is only for project\.type mobile-app/);
});

// ---------------------------------------------------------------------------
// Is everything there that the build needs?
// ---------------------------------------------------------------------------

const DOCTOR = (android: string): string => `Doctor summary (to see all details, run flutter doctor -v):
[√] Flutter (Channel stable, 3.50.1, on Microsoft Windows, locale en-US)
${android}
[!] Visual Studio - develop Windows apps (Visual Studio Community 2026 18.7.3)
    X Visual Studio is missing necessary components. Please re-run the Visual Studio installer.
[√] Connected device (3 available)
`;
const ANDROID_OK = DOCTOR('[√] Android toolchain - develop for Android devices (Android SDK version 37.0.0)');
const NO_LICENSES = DOCTOR('[!] Android toolchain - develop for Android devices (Android SDK version 37.0.0)\n    ! Some Android licenses not accepted. To resolve this, run: flutter doctor --android-licenses');
const NO_SDK = DOCTOR('[X] Android toolchain - develop for Android devices\n    X Unable to locate Android SDK.');
const DESKTOP_ONLY = JSON.stringify([{ name: 'Windows', id: 'windows', targetPlatform: 'windows-x64' }]);
const PHONE = JSON.stringify([{ name: 'Pixel', id: 'x', targetPlatform: 'android-arm64' }]);
const EMULATORS = '1 available emulator:\n\nId      • Name    • Manufacturer • Platform\n\nPixel_3 • Pixel 3 • Google       • android\n\nTo run an emulator, run \'flutter emulators --launch <emulator id>\'.\n';

/** A pretended computer. An answer that is left out is a command that failed or took too long. */
function computer(answers: Record<string, string> = {}, absent: string[] = [], chromium = true): ReadinessDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    exists: (command) => !absent.includes(command),
    run: async (command, args) => {
      const line = [command, ...args].join(' ');
      asked.push(line);
      return answers[line];
    },
    chromium: () => chromium,
  };
}
const configFor = (project: ProjectSection): ProjectConfig => validateConfig(YAML.parse(renderConfig(defaultAnswers(project))));
const READY_PHONE = { 'flutter doctor': ANDROID_OK, 'flutter devices --machine': PHONE, 'opencode mcp list': '✓ dart  connected\n' };

test('readiness: what each technology needs is named, with the way to get it', async () => {
  const names = async (id: Parameters<typeof projectFor>[0], deps: ReadinessDeps): Promise<string[]> =>
    (await findMissing(configFor(projectFor(id, id === 'flutter' ? 'mobile-app' : 'website')), '.', deps)).map((m) => `${m.blocks ? '' : '(only a reminder) '}${m.what}. ${m.fix}`);

  assert.deepEqual(await names('react-vite', computer()), []);
  assert.deepEqual(await names('nextjs', computer({}, ['npm'], false)), ['npm. Install Node.js: https://nodejs.org', 'Chromium. Run: npx playwright install chromium']);
  assert.deepEqual(await names('blazor-wasm', computer({ 'dotnet --list-sdks': '10.0.301 [C:\\dotnet\\sdk]\n' })), []);
  const sdk = '.NET SDK. Install it: https://dotnet.microsoft.com/download';
  assert.deepEqual(await names('blazor-web-app', computer({ 'dotnet --list-sdks': '' })), [sdk], 'only the runtime is installed');
  assert.deepEqual(await names('blazor-web-app', computer({}, ['dotnet'])), [sdk]);

  assert.deepEqual(await names('flutter', computer(READY_PHONE)), []);
  assert.deepEqual(await names('flutter', computer({}, ['flutter'])), ['Flutter. Install it: https://docs.flutter.dev/get-started']);
  assert.deepEqual(await names('flutter', computer({ ...READY_PHONE, 'flutter doctor': NO_LICENSES })), ['Android licenses. Run: flutter doctor --android-licenses']);
  assert.deepEqual(await names('flutter', computer({ ...READY_PHONE, 'flutter doctor': NO_SDK })), ['Android SDK. Install Android Studio, then run: flutter doctor']);
  assert.deepEqual(await names('flutter', computer({ 'flutter doctor': ANDROID_OK, 'flutter devices --machine': DESKTOP_ONLY, 'flutter emulators': 'No emulators available.', 'opencode mcp list': '✓ pencil  connected\n' })), [
    '(only a reminder) a phone or an emulator. Connect a phone, or create an emulator in Android Studio',
    '(only a reminder) the Dart MCP server, which lets the builder start and inspect the app. Run: opencode mcp add dart --global -- dart mcp-server',
  ]);
  assert.deepEqual(await names('flutter', computer({ ...READY_PHONE, 'flutter devices --machine': DESKTOP_ONLY, 'flutter emulators': EMULATORS })), [], 'an emulator can be started later');
  assert.match((await names('flutter', computer({ ...READY_PHONE, 'opencode mcp list': 'No MCP servers configured\n' })))[0], /the Dart MCP server/);
});

test('readiness: what nobody can read or what takes too long does not stop anything', async () => {
  const flutter = configFor(projectFor('flutter', 'mobile-app'));
  for (const deps of [computer(), computer({ 'flutter doctor': 'Something else', 'flutter devices --machine': '{', 'flutter emulators': '?', 'opencode mcp list': '' })]) {
    assert.deepEqual((await findMissing(flutter, '.', deps)).filter((m) => m.blocks), []);
  }
  assert.deepEqual(await findMissing(configFor(projectFor('blazor-wasm', 'web-app')), '.', computer()), []);
  // Before the build only what it needs is asked, because each command takes seconds.
  const deps = computer(READY_PHONE);
  await findMissing(flutter, '.', deps, true);
  assert.deepEqual(deps.asked, ['flutter doctor']);
  // An app without an Android folder is not built for Android.
  assert.deepEqual(await findMissing({ ...flutter, project: { ...flutter.project, checks: ['flutter test'] } }, '.', computer({ 'flutter doctor': NO_SDK }), true), []);
  // A technology that is not in the list works as before.
  assert.deepEqual(await findMissing(configFor({ root: '.', setup: [], checks: [] }), '.', computer({}, ['npm'], false)), []);
});

test('final look: how to start a phone is said', async () => {
  assert.equal(await phoneStart(computer(READY_PHONE)), undefined);
  assert.equal(await phoneStart(computer({ 'flutter devices --machine': DESKTOP_ONLY, 'flutter emulators': EMULATORS })), 'flutter emulators --launch Pixel_3');
  assert.equal(await phoneStart(computer({ 'flutter devices --machine': DESKTOP_ONLY, 'flutter emulators': 'No emulators available.' })), 'Connect a phone, or create an emulator in Android Studio');
});

/** A Flutter project in the fixture repository. Its checks need no Flutter. */
function flutterRepo(repo: string): void {
  const file = path.join(repo, '.ds-factory', 'config.yaml');
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace('  root: "."\n', '  root: "."\n  type: mobile-app\n  stack: flutter\n').replace('design:\n', '  dev: false\ndesign:\n'));
  commitAll(repo, 'chore: flutter');
}

test('a mobile job: what is missing is said after the plan, stops the build before an agent starts, and "try again" goes on', async () => {
  await withRepo(async (repo, env) => {
    flutterRepo(repo);
    const calls: AgentRequest[] = [];
    let deps = computer({ 'flutter doctor': NO_LICENSES });
    const drive = async (id: string): Promise<Job> => {
      await runFactory(repo, { jobQuery: id, deps: { runAgent: agent({}, calls), readiness: deps } });
      return loadJob(repo, id);
    };
    const id = brief(repo, env);
    assert.equal((await drive(id)).stage, 'plan-review');
    assert.ok(stageHint(loadJob(repo, id)).includes('Needed before the build: Android licenses. Run: flutter doctor --android-licenses'));
    await approveJob(repo, id);
    await drive(id);
    await approveJob(repo, id);

    const question = 'The build cannot start yet. Missing on this computer:\n- Android licenses. Run: flutter doctor --android-licenses\nThen try again. Your approvals are saved.';
    for (const _ of [1, 2]) {
      const job = await drive(id);
      assert.deepEqual([job.stage, job.reason, job.resumeStage, job.question], ['needs-human', 'tools-missing', 'build', question]);
      assert.ok(!roles(calls).includes('builder'));
      await retryJob(repo, id);
    }
    const before = loadJob(repo, id);
    deps = computer({ 'flutter doctor': ANDROID_OK, 'flutter devices --machine': DESKTOP_ONLY, 'flutter emulators': EMULATORS });
    const done = await drive(id);
    assert.equal(done.stage, 'final-review', done.error);
    assert.deepEqual([done.designHash, done.taskApprovals, done.round], [before.designHash, before.taskApprovals, 1]);
    const hints = stageHint(done).join('\n');
    assert.match(hints, /Start a phone first: flutter emulators --launch Pixel_3/);
    assert.ok(hints.includes(`See the app on an emulator or a phone. In ${done.worktree} run: flutter run`), hints);
    assert.ok(fs.existsSync(jobDir(repo, id)));
  }, { checks: ['node check-gate.mjs flutter build apk'], finalLook: true });
});

test('doctor and init: what is missing is listed, and init still ends well', async () => {
  await withRepo(async (repo) => {
    flutterRepo(repo);
    const missing = await findMissing(configFor(projectFor('flutter', 'mobile-app')), repo, computer({ ...READY_PHONE, 'flutter doctor': NO_LICENSES, 'opencode mcp list': '✓ pencil  connected\n' }));
    const checks = runDoctor(repo, [], missing).checks.filter((c) => c.name === 'build-tools');
    assert.deepEqual(checks.map((c) => c.status), ['error', 'warn']);
    assert.match(checks[0].detail, /^Android licenses\. Run: flutter doctor --android-licenses$/);

    const out: string[] = [];
    const cwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(path.dirname(repo), 'new-'));
    process.chdir(dir);
    try {
      const harnesses = [{ name: 'opencode' as const, command: 'opencode', installed: true, models: [] }];
      const code = await runCli(['init', '--new', '--yes', '--type', 'mobile-app'], { out: (l) => out.push(l), err: (l) => out.push(l) }, {
        detect: async () => ({ harnesses, project: { root: '.', setup: [], checks: [] }, rules: {}, notes: [] }),
        readiness: computer({}, ['flutter']),
      });
      assert.equal(code, 0, out.join('\n'));
    } finally {
      process.chdir(cwd);
    }
    assert.match(out.join('\n'), /build-tools: Flutter\. Install it/);
    if (process.platform !== 'darwin') assert.match(out.join('\n'), /iPhone builds need a Mac/);
  });
});

// ---------------------------------------------------------------------------
// Instructions and skills
// ---------------------------------------------------------------------------

/** The prompt of each role, by its name in the snapshot. */
function promptsFor(opts: Parameters<typeof promptSnapshot>[1]): Record<string, string> {
  return Object.fromEntries(promptSnapshot('ds-designer', { intake: true, ...opts }).split(/^######## /m).slice(1).map((part) => [part.slice(0, part.indexOf('\n')), part]));
}
const PHONE_PAGE = { file: 'home.html', title: 'Home', sizes: ['phone' as const] };

test('instructions: a project without type and technology gets the same words as before', () => {
  const before = fs.readFileSync(path.join(FIXTURES_DIR, 'prompts-ds-designer.txt'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(promptSnapshot('ds-designer', { intake: true }), before);
});

test('instructions: each technology gives the builder its rules and its starter', () => {
  for (const stack of STACKS) {
    const all = promptsFor({ project: projectFor(stack.id, typesOf(stack.id)[0]) });
    for (const part of [`### Technology: ${stack.label}`, `run "${stack.starter}"`, 'everything except .git, AGENTS.md and CLAUDE.md from starter-tmp', 'Keep the names of folders and projects', 'Never change the technology', stack.id.startsWith('blazor') ? 'take over tokens.css as it is' : 'tokens.css into the theme', ...stack.rules]) {
      assert.ok(all.builder.includes(part), `${stack.id}: ${part}`);
    }
    for (const role of ['intake', 'planner']) assert.ok(all[role].includes(`built with ${stack.label}.`), role);
    assert.ok(!all.designer.includes(stack.starter), 'the designer does not build');
    const other = promptSnapshot('Penpot', { project: projectFor(stack.id, typesOf(stack.id)[0]) });
    assert.doesNotMatch(other, /tokens\.css/, 'only ds-designer makes that file');
    assert.equal(/screenshots are missing or unreadable, use CHANGES/.test(other), stack.id !== 'flutter', stack.id);
  }
});

test('instructions: intake and planner know the type, and a mobile app is planned for phones only', () => {
  const mobile = promptsFor({ project: projectFor('flutter', 'mobile-app'), pages: [PHONE_PAGE] });
  assert.match(mobile.intake, /This project is a mobile app, built with Flutter\. When the request does not fit that, for example a desktop page in a mobile app, ask with NEEDS-INFO\./);
  assert.match(mobile.planner, /"sizes" is always \["phone"\], because this is a mobile app\./);
  assert.match(mobile.planner, /Effect: null, because this is a mobile app\./);
  assert.match(mobile.planner, /"sizes": \["phone"\] \}/);
  assert.doesNotMatch(mobile.planner, /A website needs both sizes|Moving gradient blobs|"desktop"/);
  assert.doesNotMatch(mobile['reviewer-design'], /both sizes|desktop\/mobile/);
  assert.match(mobile['reviewer-design'], /\(phone, with safe areas\)/);

  assert.match(promptsFor({ project: projectFor('nextjs', 'website') }).planner, /one title and description for each page/);
  assert.match(promptsFor({ project: projectFor('react-vite', 'web-app') }).planner, /empty, loading and error state/);
  assert.match(promptsFor({ project: { type: 'web-app' } }).planner, /This project is a web app\./);

  const both = { ...PHONE_PAGE, sizes: ['desktop' as const, 'phone' as const] };
  assert.match(promptsFor({ pages: [both] })['reviewer-design'], /in both sizes/);
  assert.match(promptsFor({ pages: [both, { ...PHONE_PAGE, file: 'a.html' }] })['reviewer-design'], /in the sizes that its page has/);
});

test('plan: a desktop page in a mobile app is refused, and the planner is told why', async () => {
  const task = (sizes: string[]): string => `## Summary\n- plan\n\n\`\`\`json\n${JSON.stringify({ tasks: [{ id: 'T1', title: 't', goal: 'g', deliverable: 'd', tool: 'ds-designer', done_when: 'w', app_routes: ['/'], pages: [{ file: 'home.html', title: 'Home', sizes }] }] })}\n\`\`\`\n`;
  const words = 'task T1: page home.html has the size "desktop", but this project is a mobile app. Use only "phone"';
  assert.throws(() => parsePlan(task(['desktop', 'phone']), true, true), { message: words });
  assert.equal(parsePlan(task(['phone']), true, true).length, 1);
  assert.equal(parsePlan(task(['desktop']), true).length, 1);

  await withRepo(async (repo, env) => {
    flutterRepo(repo);
    const file = path.join(repo, '.ds-factory', 'config.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('tool: "pen.dev"', 'tool: "ds-designer"'));
    commitAll(repo, 'chore: ds-designer');
    const calls: AgentRequest[] = [];
    const run = agent({ planner: (req) => fs.writeFileSync(req.outputPath!, task(roles(calls).filter((r) => r === 'planner').length > 1 ? ['phone'] : ['desktop'])) }, calls);
    const id = brief(repo, env);
    await runFactory(repo, { jobQuery: id, deps: { runAgent: run, readiness: computer({ 'flutter doctor': ANDROID_OK }) } });
    assert.equal(loadJob(repo, id).stage, 'plan-review', loadJob(repo, id).error);
    assert.ok(calls.at(-1)!.prompt.includes(words));
  });
});

test('skills: each technology has pinned ones for builder and code reviewer', () => {
  const pins = verifySkillPins();
  assert.equal(pins.ok, true, pins.errors.join('; '));
  for (const stack of STACKS) {
    for (const role of ['builder', 'reviewer-code'] as const) assert.deepEqual(skillsForRole(role, { stack: stack.id }), [...skillsForRole(role), ...stack.skills]);
    for (const name of stack.skills) {
      if (!name.startsWith('vercel-')) assert.ok(SKILL_BRIEFS[name].split(/\s+/).length <= 120, `${name} is too long`);
      assert.ok(fs.existsSync(path.join(packageRoot(), 'skills', name, 'LICENSE')), name);
    }
  }
  for (const stack of ['react-vite', 'nextjs'] as const) {
    // A new project has no package.json yet, so React cannot be seen there.
    for (const react of [true, false]) assert.equal(skillsForRole('builder', { stack, react }).filter((n) => n === 'vercel-react-best-practices').length, 1);
  }
  assert.deepEqual(skillsForRole('reviewer-design', { stack: 'flutter' }), ['accessibility']);
  assert.deepEqual(skillsForRole('reviewer-design', { stack: 'nextjs' }), ['web-design-guidelines', 'accessibility']);
  assert.doesNotMatch(SKILL_BRIEFS['author-component'], /Gold-plating/);
});

test('project notes: Flutter and Blazor projects are described too', async () => {
  await withRepo(async (repo) => {
    const put = (rel: string, text = 'x'): void => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    put('lib/screens/home.dart');
    put('lib/widgets/card.dart');
    put('lib/theme.dart');
    put('pubspec.yaml', 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n  go_router: ^17.0.0\ndev_dependencies:\n  flutter_lints: ^6.0.0\n');
    commitAll(repo, 'feat: flutter');
    const flutter = projectNotes(repo);
    for (const part of ['- lib/screens/home.dart', '- lib/widgets/card.dart', '- lib/theme.dart', 'Dependencies: flutter, go_router', 'Dev dependencies: flutter_lints']) assert.ok(flutter.includes(part), part);
  });
  await withRepo(async (repo) => {
    for (const rel of ['Site/Components/Pages/Home.razor', 'Site/Components/Layout/NavMenu.razor', 'Site/bin/Debug/Pages/Old.razor', 'Site/obj/x.css']) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), 'x');
    }
    fs.writeFileSync(path.join(repo, 'Site/Site.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="Markdig" Version="1.0" /></ItemGroup></Project>');
    commitAll(repo, 'feat: blazor');
    const blazor = projectNotes(repo);
    for (const part of ['- Site/Components/Pages/Home.razor', '- Site/Components/Layout/NavMenu.razor', 'Packages of Site/Site.csproj: Markdig']) assert.ok(blazor.includes(part), part);
    assert.doesNotMatch(blazor, /bin\/|obj\//);
  });
});
