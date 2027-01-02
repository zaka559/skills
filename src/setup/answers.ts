import { DS_DESIGNER, dsDesignerProblem, isDsDesigner, type DsDesignerState } from '../core/dsDesigner.js';
import { TYPES, TYPE_IDS, stackOf, stacksFor, typesOf } from '../core/stacks.js';
import type { ProjectType, StackId } from '../core/types.js';
import { rulesFor } from './detect.js';
import { presetCandidates, presetModels } from './models.js';
import { CLAUDE_UNATTENDED_ARGS, PLACEHOLDER_MODELS, defaultAnswers, designFor } from './render.js';
import type { Detection, HarnessDetection, HarnessName, McpServer, ModelChoice, ModelInfo, PresetName, RulesAnswers, SetupAnswers, SetupFlags } from './types.js';

export const HARNESS_LABELS: Record<HarnessName, string> = { opencode: 'OpenCode', 'claude-code': 'Claude Code' };
export const CLAUDE_MODELS: ModelChoice = { fast: 'haiku', smart: 'opus', vision: 'opus' };
/** The first one is the default, also when it still has to be installed: unlike the others, it needs no setup in a chat. */
export const KNOWN_DESIGN_TOOLS = [DS_DESIGNER, 'Penpot', 'Pencil (pen.dev)'];
const NOT_CONNECTED = 'Design tasks will stop until it is connected.';
const NOT_READY = 'Design tasks will stop until this is fixed.';

/** What is known about the design tools on this computer. */
interface DesignTools {
  mcp?: McpServer[];
  dsDesigner?: DsDesignerState;
}

export const toolsFor = (detection: Detection, harness: HarnessName): DesignTools => ({
  mcp: detection.harnesses.find((h) => h.name === harness)?.mcp,
  dsDesigner: detection.dsDesigner,
});

export function isPlaceholder(id: string): boolean {
  return Object.values(PLACEHOLDER_MODELS).includes(id);
}

export function providersOf(models: ModelInfo[]): string[] {
  return [...new Set(models.map((m) => m.provider))].sort((a, b) => Number(b === 'opencode') - Number(a === 'opencode') || (a < b ? -1 : 1));
}

/** Free, then low cost. Premium is never picked without asking. */
export function recommendedModels(harness: HarnessDetection): ModelChoice {
  if (harness.name === 'claude-code') return CLAUDE_MODELS;
  const allowed: PresetName[] = [];
  for (const preset of ['free', 'low'] as const) {
    allowed.unshift(preset);
    for (const provider of providersOf(harness.models)) {
      const found = presetModels(harness.models, provider, preset);
      if (!found) continue;
      const vision = found.vision ?? allowed.flatMap((p) => presetCandidates(harness.models, p)).find((m) => m.vision)?.id;
      return { fast: found.fast, smart: found.smart, vision: vision ?? PLACEHOLDER_MODELS.vision };
    }
  }
  return PLACEHOLDER_MODELS;
}

/** Ready to design: connected, or for ds-designer installed. undefined = unknown */
export function designConnected(tool: string, { mcp, dsDesigner }: DesignTools): boolean | undefined {
  if (isDsDesigner(tool)) return dsDesigner && !dsDesignerProblem(dsDesigner);
  return mcp?.some((s) => s.connected && designFor(s.name).tool === designFor(tool).tool);
}

/** Why design tasks would stop, or undefined when they would not or when it is unknown. */
export function designWarning(tool: string, tools: DesignTools, harness: HarnessName): string | undefined {
  if (isDsDesigner(tool)) {
    const problem = tools.dsDesigner && dsDesignerProblem(tools.dsDesigner);
    return problem && `${problem.replace(/\.$/, '')}. ${NOT_READY}`;
  }
  return designConnected(tool, tools) === false ? `${tool} is not connected in ${HARNESS_LABELS[harness]}. ${NOT_CONNECTED}` : undefined;
}

/** "Pencil (pen.dev)" is `--design-tool pencil`. */
const flagValue = (tool: string): string => tool.toLowerCase().split(' ')[0];

/** After the default, connected ones first, because those work without more setup. */
export function connectedFirst(tools: string[], found: DesignTools): string[] {
  const rank = (tool: string): number => (isDsDesigner(tool) ? 2 : Number(designConnected(tool, found) ?? false));
  return [...tools].sort((a, b) => rank(b) - rank(a));
}

export function connectionState(tool: string, found: DesignTools): string {
  const ready = designConnected(tool, found);
  if (isDsDesigner(tool)) return ready === undefined ? 'recommended' : ready ? 'recommended, installed' : 'recommended, must be installed or updated';
  return ready === undefined ? 'could not be checked' : ready ? 'connected' : 'not connected';
}

/** What init would ask in a terminal and no flag has answered, one line per flag. */
export function openQuestions(detection: Detection, flags: SetupFlags, answers: SetupAnswers, ask: 'new' | 'existing'): string[] {
  const found = toolsFor(detection, answers.defaultHarness);
  const { models } = answers.harnesses[0];
  const open: Array<[string, string]> = [];
  if (!flags.harness && detection.harnesses.filter((h) => h.installed).length !== 1) {
    open.push(['--harness', detection.harnesses.map((h) => `${h.name} (${h.installed ? 'installed' : 'not installed'})`).join(', ')]);
  }
  if (!flags.mode) open.push(['--mode', 'session (recommended: one chat of yours leads the job, and its model does the work), cli (ds-factory runs the agents unattended, with the --model-... flags)']);
  if (answers.mode === 'cli') for (const [alias, given] of [['fast', flags.modelFast], ['smart', flags.modelSmart], ['vision', flags.modelVision]] as const) {
    if (!given) open.push([`--model-${alias}`, isPlaceholder(models[alias]) ? 'no suitable model was found, so pass an id' : `recommended: ${models[alias]}`]);
  }
  if (!flags.designTool) {
    open.push(['--design-tool', connectedFirst(KNOWN_DESIGN_TOOLS, found).map((tool) => `${flagValue(tool)} (${connectionState(tool, found)})`).join(', ')]);
  }
  const { type, stack } = answers.project;
  if (type && stack) {
    const names = (ids: string[], first: string): string => [`${first} (recommended)`, ...ids.filter((id) => id !== first)].join(', ');
    const types = ask === 'new' && !flags.stack ? TYPE_IDS : typesOf(stack);
    if (!flags.type && types.length > 1) open.push(['--type', names(types, type)]);
    const stacks = stacksFor(type).map((s) => s.id);
    if (ask === 'new' && !flags.stack && stacks.length > 1) open.push(['--stack', names(stacks, stacks[0])]);
  }
  if (!flags.delivery) open.push(['--delivery', 'local (recommended), github']);
  if (!flags.base) open.push(['--base', 'auto (recommended), or a branch name']);
  return open.map(([flag, choices]) => `${flag.padEnd(16)}${choices}`);
}

export function recommendedAnswers(detection: Detection, flags: SetupFlags): { answers: SetupAnswers; warnings: string[] } {
  const warnings: string[] = [];
  const name = flags.harness ?? detection.harnesses.find((h) => h.installed)?.name ?? 'opencode';
  const harness = detection.harnesses.find((h) => h.name === name) ?? detection.harnesses[0];
  if (!harness.installed) warnings.push(`${HARNESS_LABELS[name]} is not installed.`);

  const suggested = recommendedModels(harness);
  const models: ModelChoice = {
    fast: flags.modelFast ?? suggested.fast,
    smart: flags.modelSmart ?? suggested.smart,
    vision: flags.modelVision ?? suggested.vision,
  };
  const missing = (['fast', 'smart', 'vision'] as const).filter((alias) => isPlaceholder(models[alias]));
  if (missing.length > 0 && flags.mode === 'cli') warnings.push(`No suitable model was found. Pass ${missing.map((alias) => `--model-${alias} <id>`).join(' ')}.`);

  const found = toolsFor(detection, name);
  const design = designFor(flags.designTool ?? DS_DESIGNER);
  const warning = designWarning(design.tool, found, name);
  if (warning) warnings.push(warning);
  else if (!isDsDesigner(design.tool) && !found.mcp) warnings.push(`${design.tool} could not be checked in ${HARNESS_LABELS[name]}. ${NOT_CONNECTED}`);

  const others = flags.designTool ? [] : KNOWN_DESIGN_TOOLS.filter((tool) => tool !== design.tool && designConnected(tool, found));
  for (const tool of others) warnings.push(`${tool} is connected. To use it instead of ${design.tool}, pass --design-tool ${flagValue(tool)}.`);

  return {
    answers: {
      ...defaultAnswers(detection.project),
      harnesses: [{ name, models }],
      defaultHarness: name,
      mode: flags.mode ?? 'session',
      design,
      rules: detection.rules,
      delivery: flags.delivery ?? 'local',
      baseBranch: flags.base ?? 'auto',
    },
    warnings,
  };
}

/** Every web starter with npm is in TypeScript. */
export function newRules(type: ProjectType, stack: StackId): RulesAnswers {
  const rules = rulesFor(type, stack);
  return stack === 'react-vite' || stack === 'nextjs' ? { ...rules, stack: `${rules.stack}, TypeScript` } : rules;
}

export function describeDetection(detection: Detection): string[] {
  const { dsDesigner } = detection;
  const harnesses = detection.harnesses.map((h) => {
    if (!h.installed) return `${HARNESS_LABELS[h.name]} not found`;
    const connected = h.mcp?.filter((s) => s.connected).map((s) => s.name) ?? [];
    const facts = [
      h.models.length > 0 ? `${h.models.length} models` : 'models could not be listed',
      h.mcp === undefined ? 'MCP servers could not be checked' : connected.length > 0 ? `${connected.join(', ')} connected` : 'no MCP server connected',
    ];
    return `${HARNESS_LABELS[h.name]}${h.version ? ` ${h.version}` : ''}, ${facts.join(', ')}`;
  });
  return dsDesigner ? [...harnesses, dsDesigner.version ? `ds-designer ${dsDesigner.version}` : 'ds-designer not found'] : harnesses;
}

export function summarizeAnswers(answers: SetupAnswers): string {
  const { project, rules } = answers;
  const commands = (list: string[]): string => list.join('; ') || 'none';
  return [
    ...answers.harnesses.flatMap((h) => [
      `Harness:   ${HARNESS_LABELS[h.name]}${answers.harnesses.length > 1 && h.name === answers.defaultHarness ? ' (default)' : ''}`,
      ...(answers.mode === 'cli' ? [`  fast:    ${h.models.fast}`, `  smart:   ${h.models.smart}`, `  vision:  ${h.models.vision}`] : []),
      ...(h.name === 'claude-code' && answers.mode === 'cli' ? [`  runs with ${CLAUDE_UNATTENDED_ARGS.join(' ')}`] : []),
    ]),
    `Agents:    ${answers.mode === 'cli' ? 'ds-factory runs them unattended' : 'you run them in your chat (its model does the work)'}`,
    `Design:    ${answers.design.tool}`,
    ...(project.type ? [`Project:   ${[TYPES[project.type].label, stackOf(project.stack)?.label].filter(Boolean).join(', ')}`] : []),
    `Setup:     ${commands(project.setup)}`,
    `Checks:    ${commands(project.checks)}`,
    `Dev:       ${project.dev ? project.dev.command : project.stack === 'flutter' ? 'none (you look at the app on an emulator or a phone)' : 'none (browser check is skipped, and design jobs ask for it)'}`,
    ...(Object.values(rules).some(Boolean) ? [`Rules:     ${[rules.type, rules.platforms, rules.stack, rules.styling].filter(Boolean).join(' | ')}`] : []),
    `Delivery:  ${answers.delivery}, base branch ${answers.baseBranch}`,
  ].join('\n');
}
