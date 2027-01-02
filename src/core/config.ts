import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  HarnessConfig,
  HarnessSessionConfig,
  ProjectConfig,
  ProjectSection,
  DesignSection,
  Role,
  RoleConfig,
} from './types.js';
import { readKind } from './stacks.js';
import { ROLES } from './types.js';

export const CONFIG_REL = '.ds-factory/config.yaml';
export const REFERENCES_REL = 'docs/references';
export const RULES_REL = 'docs/rules.md';
export const JOBS_REL = '.ds-factory/jobs';
export const WORKTREES_REL = '.ds-factory/worktrees';
export const BRIEFS_REL = 'docs/briefs';
export const DESIGNS_REL = 'docs/designs';

export function configPath(repoRoot: string): string {
  return path.join(repoRoot, CONFIG_REL);
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function stringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value as string[];
}

export function validateConfig(raw: unknown): ProjectConfig {
  const root = requireObject(raw, 'config');

  const projectRaw = requireObject(root.project, 'project');
  const projectRoot = typeof projectRaw.root === 'string' && projectRaw.root.trim() ? projectRaw.root.trim() : '.';
  if (/^([\\/]|[a-zA-Z]:)/.test(projectRoot) || projectRoot.split(/[\\/]/).includes('..')) {
    throw new Error('project.root must be a relative path inside the repository');
  }
  const project: ProjectSection = {
    root: projectRoot,
    ...readKind(projectRaw.type ?? undefined, projectRaw.stack ?? undefined),
    setup: stringArray(projectRaw.setup, 'project.setup'),
    checks: stringArray(projectRaw.checks, 'project.checks'),
  };
  if (projectRaw.dev === false) project.dev = false;
  else if (projectRaw.dev !== undefined && projectRaw.dev !== null) {
    const devRaw = requireObject(projectRaw.dev, 'project.dev');
    project.dev = {
      command: requireString(devRaw.command, 'project.dev.command'),
      url: requireString(devRaw.url, 'project.dev.url'),
    };
    if (!project.dev.command.includes('{port}')) {
      throw new Error('project.dev.command must contain {port}');
    }
    if (!project.dev.url.includes('{port}')) {
      throw new Error('project.dev.url must contain {port}');
    }
  }

  const designRaw = requireObject(root.design, 'design');
  const design: DesignSection = {
    tool: requireString(designRaw.tool, 'design.tool'),
    notes: requireString(designRaw.notes, 'design.notes'),
  };
  if (designRaw.max_tokens !== undefined && designRaw.max_tokens !== null) {
    const max = designRaw.max_tokens;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) throw new Error('design.max_tokens must be a positive whole number');
    design.max_tokens = max;
  }
  if (designRaw.directions !== undefined && designRaw.directions !== null) {
    if (typeof designRaw.directions !== 'boolean') throw new Error('design.directions must be true or false');
    design.directions = designRaw.directions;
  }
  if (designRaw.final_look !== undefined && designRaw.final_look !== null) {
    if (typeof designRaw.final_look !== 'boolean') throw new Error('design.final_look must be true or false');
    design.final_look = designRaw.final_look;
  }
  if (designRaw.critic_rounds !== undefined && designRaw.critic_rounds !== null) {
    const rounds = designRaw.critic_rounds;
    if (typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds < 0 || rounds > 5) throw new Error('design.critic_rounds must be a whole number from 0 to 5');
    design.critic_rounds = rounds;
  }

  const baseBranchRaw = root.base_branch ?? 'auto';
  if (typeof baseBranchRaw !== 'string' || baseBranchRaw.trim() === '') {
    throw new Error('base_branch must be a non-empty string ("auto" or a branch name)');
  }
  const baseBranch = baseBranchRaw.trim();

  const harnessesRaw = requireObject(root.harnesses, 'harnesses');
  const harnesses: Record<string, HarnessConfig> = {};
  for (const [name, value] of Object.entries(harnessesRaw)) {
    const h = requireObject(value, `harnesses.${name}`);
    const modeRaw = h.mode ?? 'session';
    if (modeRaw !== 'cli' && modeRaw !== 'session') {
      throw new Error(`harnesses.${name}.mode must be "cli" or "session"`);
    }
    // In chat mode the model of each chat does the work, so models may be left out.
    const modelsRaw = modeRaw === 'session' && h.models === undefined ? {} : requireObject(h.models, `harnesses.${name}.models`);
    const models: Record<string, string> = {};
    for (const [alias, modelId] of Object.entries(modelsRaw)) {
      models[alias] = requireString(modelId, `harnesses.${name}.models.${alias}`);
    }
    if (modeRaw === 'cli' && Object.keys(models).length === 0) {
      throw new Error(`harnesses.${name}.models must define at least one model`);
    }
    let sessionCfg: HarnessSessionConfig | undefined;
    if (h.session !== undefined) {
      const s = requireObject(h.session, `harnesses.${name}.session`);
      if (s.open !== undefined && typeof s.open !== 'boolean') throw new Error(`harnesses.${name}.session.open must be true or false`);
      const percent = typeof s.limit === 'string' ? Number(/^(\d{1,2})\s*%$/.exec(s.limit.trim())?.[1]) : undefined;
      if (s.limit !== undefined && !(percent === undefined ? Number.isInteger(s.limit) && (s.limit as number) >= 20_000 : percent >= 10 && percent <= 90)) {
        throw new Error(`harnesses.${name}.session.limit must be a part of the model's memory from "10%" to "90%", or a number of tokens, at least 20000`);
      }
      sessionCfg = {
        ...(s.command !== undefined ? { command: requireString(s.command, `harnesses.${name}.session.command`) } : {}),
        ...(s.open !== undefined ? { open: s.open } : {}),
        ...(s.limit !== undefined ? { limit: s.limit as number | string } : {}),
      };
    }
    harnesses[name] = {
      command: requireString(h.command, `harnesses.${name}.command`),
      mode: modeRaw,
      models,
      ...(sessionCfg ? { session: sessionCfg } : {}),
      ...(h.extra_args !== undefined
        ? { extra_args: stringArray(h.extra_args, `harnesses.${name}.extra_args`) }
        : {}),
    };
  }
  if (Object.keys(harnesses).length === 0) throw new Error('harnesses must define at least one harness');

  const defaultHarness = requireString(root.default_harness, 'default_harness');
  if (!harnesses[defaultHarness]) {
    throw new Error(`default_harness "${defaultHarness}" is not defined in harnesses`);
  }

  const rolesRaw = root.roles === undefined ? {} : requireObject(root.roles, 'roles');
  const roles: Partial<Record<Role, RoleConfig>> = {};
  for (const [name, value] of Object.entries(rolesRaw)) {
    if (!ROLES.includes(name as Role)) {
      throw new Error(`unknown role "${name}"`);
    }
    const r = requireObject(value, `roles.${name}`);
    let harness: string | undefined;
    if (r.harness !== undefined) {
      harness = requireString(r.harness, `roles.${name}.harness`);
      if (!harnesses[harness]) throw new Error(`roles.${name}.harness "${harness}" is not defined`);
    }
    const effectiveHarness = harness ?? defaultHarness;
    const inChat = harnesses[effectiveHarness].mode === 'session';
    const model = inChat && r.model === undefined ? 'smart' : requireString(r.model, `roles.${name}.model`);
    if (!inChat && !(model in harnesses[effectiveHarness].models)) {
      throw new Error(
        `roles.${name}.model "${model}" is not a model alias in harness "${effectiveHarness}"`,
      );
    }
    roles[name as Role] = { model, ...(harness ? { harness } : {}) };
  }

  const delivery = (root.delivery ?? 'local') as string;
  if (!['auto', 'github', 'local'].includes(delivery)) {
    throw new Error('delivery must be auto, github or local');
  }
  const mergeMethod = (root.merge_method ?? 'squash') as string;
  if (!['squash', 'merge', 'rebase'].includes(mergeMethod)) {
    throw new Error('merge_method must be squash, merge or rebase');
  }
  const approvals = root.approvals ?? undefined;
  if (approvals !== undefined && approvals !== 'anywhere' && approvals !== 'dashboard') throw new Error('approvals must be anywhere or dashboard');
  const maxRoundsRaw = root.max_rounds ?? 3;
  if (typeof maxRoundsRaw !== 'number' || !Number.isInteger(maxRoundsRaw) || maxRoundsRaw < 1) {
    throw new Error('max_rounds must be a positive integer');
  }

  return {
    ...(approvals ? { approvals } : {}),
    project,
    design,
    base_branch: baseBranch,
    default_harness: defaultHarness,
    harnesses,
    roles,
    delivery: delivery as ProjectConfig['delivery'],
    merge_method: mergeMethod as ProjectConfig['merge_method'],
    max_rounds: maxRoundsRaw,
  };
}

export function loadConfig(repoRoot: string): ProjectConfig {
  const file = configPath(repoRoot);
  if (!fs.existsSync(file)) {
    throw new Error(`Missing ${CONFIG_REL}. Run "ds-factory init" first.`);
  }
  const text = fs.readFileSync(file, 'utf8');
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch (err) {
    throw new Error(`Invalid YAML in ${CONFIG_REL}: ${(err as Error).message}`);
  }
  return validateConfig(parsed);
}

/** The setting of today counts, also for a job that started before it. */
export function onlyDashboardApproves(repoRoot: string, job: { config: ProjectConfig }): boolean {
  try {
    return loadConfig(repoRoot).approvals === 'dashboard';
  } catch {
    return job.config.approvals === 'dashboard';
  }
}

interface ResolvedRole {
  harnessName: string;
  mode: 'cli' | 'session';
  command: string;
  extraArgs: string[];
  modelId: string;
  sessionCommand?: string;
  openChat: boolean;
  /** Left out = the usual limit. See chatLimit(). */
  chatLimit?: number | string;
}

/** Long chats forget and mix things up well before they are technically full. */
const CHAT_PART = 0.4;
/** With a very large memory the part alone is too much: each step sends the whole chat again, and harnesses shorten it by themselves. */
const CHAT_MAX = 200_000;
/** The usual size, for a model that does not say its own. */
const USUAL_WINDOW = 200_000;

/** Tokens at which a chat is full. */
export function chatLimit(setting: number | string | undefined, window = USUAL_WINDOW): number {
  if (typeof setting === 'number') return setting;
  return setting ? Math.round((window * Number.parseInt(setting, 10)) / 100) : Math.min(Math.round(window * CHAT_PART), CHAT_MAX);
}

export function resolveRole(config: ProjectConfig, role: Role): ResolvedRole {
  const roleCfg = config.roles[role] ?? { model: 'smart' };
  const harnessName = roleCfg.harness ?? config.default_harness;
  const harness = config.harnesses[harnessName];
  if (!harness) throw new Error(`harness "${harnessName}" for role ${role} is not configured`);
  const mode = harness.mode ?? 'session';
  const modelId = harness.models[roleCfg.model] ?? '';
  if (!modelId && (mode === 'cli' || harness.session?.command?.includes('{model}'))) {
    throw new Error(`model alias "${roleCfg.model}" for role ${role} not found in harness ${harnessName}`);
  }
  return {
    harnessName,
    mode,
    command: harness.command,
    extraArgs: harness.extra_args ?? [],
    modelId,
    openChat: harness.session?.open ?? true,
    ...(harness.session?.limit ? { chatLimit: harness.session.limit } : {}),
    ...(harness.session?.command ? { sessionCommand: harness.session.command } : {}),
  };
}
