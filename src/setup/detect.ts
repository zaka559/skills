import fs from 'node:fs';
import path from 'node:path';
import { commandExists, spawnCommand } from '../adapters/process.js';
import { CONFIG_REL } from '../core/config.js';
import { dsDesignerState, type DsDesignerState } from '../core/dsDesigner.js';
import { TYPES, detectStack, stackOf } from '../core/stacks.js';
import type { ProjectConfig, ProjectSection, ProjectType, StackId } from '../core/types.js';
import { joinCatalogue, type Catalogue } from './models.js';
import type { Detection, HarnessDetection, HarnessName, McpServer, ModelInfo, RulesAnswers } from './types.js';

const COMMAND_TIMEOUT_MS = 15_000;
const CATALOGUE_URL = 'https://models.dev/api.json';
const CATALOGUE_TIMEOUT_MS = 10_000;

export const HARNESS_COMMANDS: Record<HarnessName, string> = { opencode: 'opencode', 'claude-code': 'claude' };

export interface DetectDeps {
  /** stdout, or undefined when the command failed or took too long. */
  run(command: string, args: string[], cwd: string): Promise<string | undefined>;
  exists(command: string): boolean;
  readText(file: string): string | undefined;
  /** Left out = not checked. */
  dsDesigner?(): DsDesignerState;
  /** Left out = no network. */
  fetchCatalogue?(): Promise<Catalogue | undefined>;
}

const realDeps: DetectDeps = {
  async run(command, args, cwd) {
    try {
      const res = await spawnCommand(command, args, { cwd, timeoutMs: COMMAND_TIMEOUT_MS, shell: process.platform === 'win32' });
      return res.timedOut || res.code !== 0 ? undefined : res.stdout;
    } catch {
      return undefined;
    }
  },
  exists: commandExists,
  dsDesigner: dsDesignerState,
  readText(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  },
  async fetchCatalogue() {
    try {
      const res = await fetch(CATALOGUE_URL, { signal: AbortSignal.timeout(CATALOGUE_TIMEOUT_MS) });
      return res.ok ? asCatalogue(await res.json()) : undefined;
    } catch {
      return undefined;
    }
  },
};

function asCatalogue(value: unknown): Catalogue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Catalogue) : undefined;
}

function lines(stdout: string): string[] {
  return stdout.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** One server per line: `✓ pencil  connected`. */
export function parseOpencodeMcp(stdout: string): McpServer[] {
  return lines(stdout).flatMap((line) => {
    const m = /^\S\s+(\S.*?)\s{2,}(\S.*)$/.exec(line);
    return m ? [{ name: m[1], connected: /^connected\b/i.test(m[2]) }] : [];
  });
}

/** One server per line: `figma: https://... - ✔ Connected`. Plugin server names contain colons. */
export function parseClaudeMcp(stdout: string): McpServer[] {
  return lines(stdout).flatMap((line) => {
    const m = /^(\S.*?): .* - (.+)$/.exec(line);
    return m ? [{ name: m[1], connected: /\bConnected\b/.test(m[2]) }] : [];
  });
}

function claudeModels(): ModelInfo[] {
  return ['haiku', 'opus', 'sonnet'].map((id) => ({ id, provider: 'claude', known: true, vision: true, eligible: false }));
}

async function opencodeModels(command: string, cwd: string, deps: DetectDeps): Promise<ModelInfo[]> {
  const [list, paths] = await Promise.all([deps.run(command, ['models'], cwd), deps.run(command, ['debug', 'paths'], cwd)]);
  const ids = lines(list ?? '').filter((l) => /^[^\s/]+\/\S+$/.test(l));
  if (ids.length === 0) return [];
  const cacheDir = lines(paths ?? '').map((l) => /^cache\s+(.+)$/.exec(l)?.[1]).find(Boolean);
  let local: Catalogue = {};
  try {
    local = asCatalogue(JSON.parse((cacheDir && deps.readText(path.join(cacheDir, 'models.json'))) || '{}')) ?? {};
  } catch {
    /* a broken cache file is the same as no cache file */
  }
  const models = joinCatalogue(ids, local);
  if (models.every((m) => m.known) || !deps.fetchCatalogue) return models;
  const live = await deps.fetchCatalogue();
  if (!live) return models;
  return joinCatalogue(ids, live).map((m, i) => (m.known ? m : models[i]));
}

/**
 * In a folder that OpenCode does not know yet, it first lists no servers and then "pending" ones, even when all of
 * them work. So ask until the list is settled. A computer without servers waits for all tries.
 */
const MCP_TRIES = 6;
const MCP_WAIT_MS = 500;

export async function mcpServers(name: HarnessName, command: string, cwd: string, deps: DetectDeps): Promise<McpServer[] | undefined> {
  for (let tries = 1; ; tries++) {
    const text = await deps.run(command, ['mcp', 'list'], cwd);
    if (text === undefined) return undefined;
    if (name !== 'opencode') return parseClaudeMcp(text);
    const servers = parseOpencodeMcp(text);
    if (tries === MCP_TRIES || (servers.length > 0 && !/\bpending\b/i.test(text))) return servers;
    await new Promise((resolve) => setTimeout(resolve, MCP_WAIT_MS));
  }
}

export async function detectHarness(name: HarnessName, command: string, cwd: string, deps: DetectDeps): Promise<HarnessDetection> {
  if (!deps.exists(command)) return { name, command, installed: false, models: [] };
  const [versionText, mcp, models] = await Promise.all([
    deps.run(command, ['--version'], cwd),
    mcpServers(name, command, cwd, deps),
    name === 'opencode' ? opencodeModels(command, cwd, deps) : claudeModels(),
  ]);
  const version = /\d+\.\d+\.\d+[^\s)]*/.exec(versionText ?? '')?.[0];
  return {
    name,
    command,
    installed: true,
    ...(version ? { version } : {}),
    models,
    ...(mcp ? { mcp } : {}),
  };
}

export async function detectSetup(cwd: string, deps: DetectDeps = realDeps): Promise<Detection> {
  const harnesses = await Promise.all(
    (Object.keys(HARNESS_COMMANDS) as HarnessName[]).map((name) => detectHarness(name, HARNESS_COMMANDS[name], cwd, deps)),
  );
  const dsDesigner = deps.dsDesigner?.();
  return { harnesses, ...(dsDesigner ? { dsDesigner } : {}), ...detectProject(cwd) };
}

/** The harnesses of an existing config, with their configured commands. Uses local data only. */
export async function detectConfigured(config: ProjectConfig, cwd: string, deps: DetectDeps = realDeps): Promise<HarnessDetection[]> {
  const local: DetectDeps = { run: deps.run, exists: deps.exists, readText: deps.readText };
  const names = (Object.keys(HARNESS_COMMANDS) as HarnessName[]).filter((name) => config.harnesses[name]);
  return Promise.all(names.map((name) => detectHarness(name, config.harnesses[name].command, cwd, local)));
}

const STYLING: Array<[string, string]> = [
  ['tailwindcss', 'Tailwind CSS'],
  ['@mui/material', 'MUI'],
  ['@chakra-ui/react', 'Chakra UI'],
  ['styled-components', 'styled-components'],
  ['sass', 'Sass'],
];

/** Project rules for a technology of the list. */
export function rulesFor(type: ProjectType, stack: StackId): RulesAnswers {
  return { type: TYPES[type].label, platforms: type === 'mobile-app' ? 'iOS, Android' : 'Responsive web', stack: stackOf(stack)!.label };
}

function suggestRules(deps: Record<string, string>): RulesAnswers {
  const has = (name: string): boolean => Object.hasOwn(deps, name);
  const webStack = has('next')
    ? ['Next.js']
    : [
        ...(has('astro') ? ['Astro'] : []),
        ...(has('vite') ? ['Vite'] : []),
        ...(has('react') ? ['React'] : []),
        ...(has('vue') ? ['Vue'] : []),
        ...(has('svelte') ? ['Svelte'] : []),
      ];
  const styling = STYLING.filter(([dep]) => has(dep)).map(([, label]) => label).join(', ');
  let base: RulesAnswers = {};
  if (has('expo')) base = { type: 'Mobile app', platforms: 'iOS, Android', stack: 'Expo' };
  else if (has('react-native')) base = { type: 'Mobile app', platforms: 'iOS, Android', stack: 'React Native' };
  else if (has('electron')) base = { type: 'Desktop app', platforms: 'Windows, macOS, Linux', stack: ['Electron', ...webStack].join(', ') };
  else if (webStack.length > 0) base = { type: 'Web app', platforms: 'Responsive web', stack: webStack.join(', ') };
  return { ...base, ...(styling ? { styling } : {}) };
}

function detectPackageManager(cwd: string): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(cwd, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(cwd, 'bun.lockb')) || fs.existsSync(path.join(cwd, 'bun.lock'))) return 'bun';
  return 'npm';
}

export function detectProject(cwd: string): { project: ProjectSection; rules: RulesAnswers; notes: string[] } {
  const notes: string[] = [];
  const found = detectStack(cwd);
  if (found?.setup) {
    notes.push(`Recognized: ${stackOf(found.stack)!.label}.`);
    return { project: { root: '.', type: found.type, stack: found.stack, setup: found.setup, checks: found.checks ?? [], dev: found.dev }, rules: rulesFor(found.type, found.stack), notes };
  }
  const pkgFile = path.join(cwd, 'package.json');
  if (!fs.existsSync(pkgFile)) {
    notes.push(`No package.json found at the repo root; edit project.root/setup/checks/dev in ${CONFIG_REL}.`);
    return { project: { root: '.', setup: [], checks: [] }, rules: {}, notes };
  }
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  } catch (err) {
    notes.push(`package.json could not be parsed (${(err as Error).message}); edit project commands manually.`);
    return { project: { root: '.', setup: [], checks: [] }, rules: {}, notes };
  }
  const pm = detectPackageManager(cwd);
  const hasLock = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'].some((f) => fs.existsSync(path.join(cwd, f)));
  const setup = pm === 'npm' && fs.existsSync(path.join(cwd, 'package-lock.json')) ? ['npm ci'] : [`${pm} install`];
  const scripts = pkg.scripts ?? {};
  const runScript = (name: string): string => (pm === 'npm' || pm === 'pnpm' || pm === 'bun' ? `${pm} run ${name}` : `yarn ${name}`);
  const checks: string[] = [];
  for (const name of ['lint', 'typecheck', 'test', 'build']) {
    if (scripts[name]) checks.push(runScript(name));
  }
  const project: ProjectSection = { root: '.', ...(found ? { type: found.type, stack: found.stack } : {}), setup, checks };
  if (scripts.dev) {
    const devArgs = pm === 'yarn' ? `yarn dev --port {port}` : `${pm} run dev -- --port {port}`;
    project.dev = { command: devArgs, url: 'http://localhost:{port}' };
  } else {
    notes.push('No "dev" script found; browser smoke is skipped until project.dev is configured.');
  }
  if (!hasLock && pm === 'npm') notes.push('No lockfile found; setup uses "npm install".');
  notes.push(`Detected package manager: ${pm}.`);
  return { project, rules: suggestRules({ ...pkg.dependencies, ...pkg.devDependencies }), notes };
}
