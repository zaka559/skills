import { commandExists, spawnCommand } from '../adapters/process.js';
import { chromiumInstalled } from '../quality/browser.js';
import { mcpServers } from '../setup/detect.js';
import { resolveRole } from './config.js';
import type { Missing, ProjectConfig } from './types.js';

/** The computer, so that a test can pretend another one. */
export interface ReadinessDeps {
  exists(command: string): boolean;
  /** undefined = it failed or took too long */
  run(command: string, args: string[], cwd: string): Promise<string | undefined>;
  chromium(): boolean;
}

const LIMIT_MS = 60_000;

export const realComputer: ReadinessDeps = {
  exists: commandExists,
  async run(command, args, cwd) {
    try {
      const res = await spawnCommand(command, args, { cwd, timeoutMs: LIMIT_MS, shell: process.platform === 'win32' });
      return res.timedOut || res.code !== 0 ? undefined : res.stdout;
    } catch {
      return undefined;
    }
  },
  chromium: () => chromiumInstalled().ok,
};

const NO_PHONE = 'Connect a phone, or create an emulator in Android Studio';

/** Phones that are connected or running, and the first emulator that could be started. undefined = could not be read */
async function phones(cwd: string, deps: ReadinessDeps): Promise<{ ready: boolean; emulator?: string } | undefined> {
  const text = await deps.run('flutter', ['devices', '--machine'], cwd);
  let devices: Array<{ targetPlatform?: string }>;
  try {
    devices = JSON.parse((text ?? '').slice((text ?? '').indexOf('[')));
  } catch {
    return undefined;
  }
  if (!Array.isArray(devices)) return undefined;
  if (devices.some((d) => /^(android|ios)/.test(d.targetPlatform ?? ''))) return { ready: true };
  const list = await deps.run('flutter', ['emulators'], cwd);
  if (list === undefined) return undefined;
  // One line for each: "Pixel_3 • Pixel 3 • Google • android".
  const emulator = list.split(/\r?\n/).map((line) => line.split('•').map((part) => part.trim())).find((parts) => /^(android|ios)$/.test(parts.at(-1) ?? ''))?.[0];
  return { ready: false, ...(emulator ? { emulator } : {}) };
}

/** What the person does before "flutter run", or undefined when a phone is there. */
export async function phoneStart(deps: ReadinessDeps = realComputer, cwd = process.cwd()): Promise<string | undefined> {
  const found = await phones(cwd, deps);
  if (!found || found.ready) return undefined;
  return found.emulator ? `flutter emulators --launch ${found.emulator}` : NO_PHONE;
}

async function android(cwd: string, deps: ReadinessDeps): Promise<Missing[]> {
  const lines = ((await deps.run('flutter', ['doctor'], cwd)) ?? '').split(/\r?\n/);
  const at = lines.findIndex((line) => /^\[.\] Android toolchain/.test(line));
  if (at < 0) return [];
  if (/^\[[Xx✗]\]/.test(lines[at])) return [{ what: 'Android SDK', fix: 'Install Android Studio, then run: flutter doctor', blocks: true }];
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => line.startsWith('['));
  const details = rest.slice(0, end < 0 ? undefined : end).join('\n');
  return /licenses? not accepted/i.test(details) ? [{ what: 'Android licenses', fix: 'Run: flutter doctor --android-licenses', blocks: true }] : [];
}

/** Things that help but that nobody needs. */
async function reminders(config: ProjectConfig, cwd: string, deps: ReadinessDeps): Promise<Missing[]> {
  const { harnessName } = resolveRole(config, 'builder');
  const { command } = config.harnesses[harnessName];
  const known = harnessName === 'opencode' || harnessName === 'claude-code' ? harnessName : undefined;
  const [found, servers] = await Promise.all([
    phones(cwd, deps),
    known && deps.exists(command) ? mcpServers(known, command, cwd, { ...deps, readText: () => undefined }) : undefined,
  ]);
  const add = known === 'opencode' ? 'opencode mcp add dart --global -- dart mcp-server' : 'claude mcp add --scope user dart -- dart mcp-server';
  return [
    ...(found && !found.ready && !found.emulator ? [{ what: 'a phone or an emulator', fix: NO_PHONE, blocks: false }] : []),
    ...(servers && !servers.some((s) => s.connected && /dart/i.test(s.name))
      ? [{ what: 'the Dart MCP server, which lets the builder start and inspect the app', fix: `Run: ${add}`, blocks: false }]
      : []),
  ];
}

/**
 * What the technology of the project needs and this computer does not have. Only what is certain is named: a command that
 * hangs or prints something unknown stops nobody. ds-factory installs nothing itself.
 */
export async function findMissing(config: ProjectConfig, cwd: string, deps: ReadinessDeps = realComputer, onlyBlocking = false): Promise<Missing[]> {
  const { stack, checks, dev } = config.project;
  const missing: Missing[] = [];
  const need = (what: string, fix: string): void => void missing.push({ what, fix, blocks: true });
  if (!stack) return missing;
  if (stack === 'flutter') {
    if (!deps.exists('flutter')) {
      need('Flutter', 'Install it: https://docs.flutter.dev/get-started');
      return missing;
    }
    const forAndroid = checks.some((c) => /\bflutter build (apk|appbundle)\b/.test(c));
    const found = await Promise.all([forAndroid ? android(cwd, deps) : [], onlyBlocking ? [] : reminders(config, cwd, deps)]);
    return found.flat();
  }
  if (stack.startsWith('blazor')) {
    // With only the .NET runtime, the list is empty.
    const sdks = deps.exists('dotnet') ? await deps.run('dotnet', ['--list-sdks'], cwd) : '';
    if (sdks !== undefined && !sdks.trim()) need('.NET SDK', 'Install it: https://dotnet.microsoft.com/download');
  } else {
    const manager = /^(npm|pnpm|yarn|bun)\b/.exec(config.project.setup[0] ?? '')?.[1];
    if (manager === 'npm' && !deps.exists('npm')) need('npm', 'Install Node.js: https://nodejs.org');
    else if (manager && !deps.exists(manager)) need(manager, `Install it: https://www.npmjs.com/package/${manager}`);
  }
  if (dev && !deps.chromium()) need('Chromium', 'Run: npx playwright install chromium');
  return missing;
}

export const missingLine = (m: Missing): string => `${m.what}. ${m.fix}`;
