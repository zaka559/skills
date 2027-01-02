import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_REL, RULES_REL, configPath, loadConfig } from '../core/config.js';
import { writeFileAtomic } from '../core/fs.js';
import { acquireRunLock } from '../core/lock.js';
import { findMissing, type ReadinessDeps } from '../core/readiness.js';
import type { Missing } from '../core/types.js';
import { gitIdentity, isGitRepo, repoRootOf } from '../core/git.js';
import { TYPE_IDS, TYPES, chooseNew, orList, pairProblem, projectFor } from '../core/stacks.js';
import { githubProblems } from '../sources/github.js';
import { describeDetection, newRules, openQuestions, recommendedAnswers, recommendedModels, summarizeAnswers } from '../setup/answers.js';
import { detectConfigured, detectSetup } from '../setup/detect.js';
import { isModelId } from '../setup/models.js';
import { answersFromConfig, diffLines, updateConfigText } from '../setup/reconfigure.js';
import { designFor } from '../setup/render.js';
import type { Detection, HarnessDetection, SetupAnswers, SetupFlags } from '../setup/types.js';
import { clackPrompter, runWizard, type Prompter } from '../setup/wizard.js';
import { runDoctor } from './doctor.js';
import { baseProblem, checkGithubAuthor, checkInitOptions, initProject, type InitOptions } from './init.js';

export const INIT_USAGE = `Usage: ds-factory init [--new | --reconfigure] [--yes] [--delivery local|github|auto] [--base <branch>]
       [--type website|web-app|mobile-app] [--stack react-vite|nextjs|blazor-web-app|blazor-wasm|flutter]
       [--harness opencode|claude-code] [--mode session|cli] [--design-tool <name>]
       [--model-fast <id>] [--model-smart <id>] [--model-vision <id>]`;

export const INIT_VALUE_FLAGS = new Set([
  '--type',
  '--stack',
  '--delivery',
  '--base',
  '--harness',
  '--mode',
  '--design-tool',
  '--model-fast',
  '--model-smart',
  '--model-vision',
]);
const INIT_SWITCHES = new Set(['--new', '--yes', '--reconfigure']);

export interface SetupDeps {
  detect?: (cwd: string) => Promise<Detection>;
  readiness?: ReadinessDeps;
  /** When set, counts as an interactive terminal. */
  prompter?: Prompter;
}

type Flags = Record<string, string | true>;
type Out = (line: string) => void;

function readSetupFlags(flags: Flags): SetupFlags {
  const unknown = Object.keys(flags).find((name) => !INIT_VALUE_FLAGS.has(name) && !INIT_SWITCHES.has(name));
  if (unknown) throw new Error(`Unknown flag ${unknown}. Run "ds-factory init --help".`);
  const text = (name: string): string | undefined => {
    const value = flags[name];
    return typeof value === 'string' ? value.trim() : undefined;
  };
  const oneOf = <T extends string>(name: string, allowed: T[]): T | undefined => {
    const value = text(name);
    if (value === undefined) return undefined;
    if (allowed.includes(value as T)) return value as T;
    throw new Error(`${name} must be ${orList(allowed)}`);
  };
  const modelId = (name: string): string | undefined => {
    const value = text(name);
    if (value !== undefined && !isModelId(value)) throw new Error(`${name} must be a model id: letters, digits and . _ : / @ # - only`);
    return value;
  };
  const designTool = text('--design-tool');
  if (designTool === '') throw new Error('--design-tool needs a name');
  const parsed: SetupFlags = {
    type: oneOf('--type', TYPE_IDS),
    stack: text('--stack'),
    harness: oneOf('--harness', ['opencode', 'claude-code']),
    mode: oneOf('--mode', ['cli', 'session']),
    modelFast: modelId('--model-fast'),
    modelSmart: modelId('--model-smart'),
    modelVision: modelId('--model-vision'),
    designTool,
    delivery: oneOf('--delivery', ['auto', 'github', 'local']),
    base: text('--base'),
  };
  return Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
}

function interactivePrompter(flags: Flags, deps: SetupDeps): Prompter | undefined {
  if (flags['--yes']) return undefined;
  if (deps.prompter) return deps.prompter;
  return process.stdin.isTTY && process.stdout.isTTY ? clackPrompter() : undefined;
}

function sayFound(lines: string[], out: Out): void {
  out('Found:');
  for (const line of lines) out(`  - ${line}`);
}

function sayWhoRuns(answers: SetupAnswers, out: Out): void {
  if (answers.mode !== 'cli') {
    out('One chat leads the job and starts a helper for each role. The model that you select in that chat does the work, not the models in the config.');
    out('To let ds-factory run the agents unattended with the models in the config, use --mode cli.');
    return;
  }
  const models = [...new Set(answers.harnesses.flatMap((h) => Object.values(h.models)))];
  out(`Agents will run unattended, as your user account, with: ${models.join(', ')}`);
  out('To run them in your own chat instead, use --mode session.');
}

export async function runInit(cwd: string, flags: Flags, out: Out, deps: SetupDeps = {}): Promise<number> {
  const setupFlags = readSetupFlags(flags);
  const root = isGitRepo(cwd) ? repoRootOf(cwd) : cwd;
  if (flags['--reconfigure']) return reconfigure(root, flags, setupFlags, out, deps);
  const options: InitOptions = {
    new: flags['--new'] === true,
    ...(setupFlags.type ? { type: setupFlags.type } : {}),
    ...(setupFlags.stack !== undefined ? { stack: setupFlags.stack } : {}),
    ...(setupFlags.delivery ? { delivery: setupFlags.delivery } : {}),
    ...(setupFlags.base !== undefined ? { base: setupFlags.base } : {}),
  };
  checkInitOptions(root, options);

  if (fs.existsSync(configPath(root))) {
    writeProject(cwd, options, out);
    out(`To change the settings in ${CONFIG_REL}, run: npx ds-factory init --reconfigure`);
    return 0;
  }

  const detection = await (deps.detect ?? detectSetup)(root);
  if (options.new) {
    const { type, stack } = chooseNew(setupFlags.type, setupFlags.stack);
    detection.project = projectFor(stack, type);
    detection.rules = newRules(type, stack);
    detection.notes = [];
  } else if (setupFlags.type) {
    const problem = detection.project.stack && pairProblem(setupFlags.type, detection.project.stack, { type: '--type', stack: '' });
    if (problem) throw new Error(problem);
    detection.project.type = setupFlags.type;
    detection.rules.type = TYPES[setupFlags.type].label;
  }
  const ask = options.new ? 'new' : 'existing';
  sayFound([...describeDetection(detection), ...detection.notes], out);

  const recommended = recommendedAnswers(detection, setupFlags);
  let answers = recommended.answers;
  const prompter = interactivePrompter(flags, deps);
  if (prompter) {
    const chosen = await runWizard(
      {
        detection,
        flags: setupFlags,
        initial: answers,
        ask,
        askRules: !fs.existsSync(path.join(root, RULES_REL)),
        gitAuthorSet: gitIdentity(root) === 'set',
        githubProblems: () => githubProblems(root),
        validateBase: (name) => baseProblem(root, name),
        reviewText: summarizeAnswers,
      },
      prompter,
    );
    if (!chosen) {
      out('Nothing was written.');
      return 1;
    }
    answers = chosen;
  } else {
    // Accepting recommendations is a decision too, so it needs --yes.
    const open = flags['--yes'] ? [] : openQuestions(detection, setupFlags, answers, ask);
    if (open.length > 0) {
      out('');
      out('There is no terminal to ask questions in, so nothing was written. Still open:');
      for (const line of open) out(`  ${line}`);
      out('');
      out('Pass these flags, or add --yes to accept the recommendation for the rest.');
      out('In Git Bash, run this command in PowerShell or Windows Terminal to get the questions.');
      return 1;
    }
    for (const warning of recommended.warnings) out(`  ! ${warning}`);
    sayWhoRuns(answers, out);
  }

  writeProject(cwd, { ...options, delivery: answers.delivery, base: answers.baseBranch, answers }, out);
  if (answers.project.stack === 'flutter' && process.platform !== 'darwin') out('  - iPhone builds need a Mac. On this computer, you see the app on an Android emulator or phone.');
  await reportDoctor(cwd, detection, out, deps);
  out('Next: npx ds-factory brief <file>');
  return 0;
}

/** Changes an existing config. Files other than the config are left alone. */
async function reconfigure(root: string, flags: Flags, setupFlags: SetupFlags, out: Out, deps: SetupDeps): Promise<number> {
  if (flags['--new'] || flags['--stack'] || flags['--type']) throw new Error(`--reconfigure cannot be used with --new, --type or --stack. Change project.type in ${CONFIG_REL}.`);
  const current = answersFromConfig(loadConfig(root));
  const problem = setupFlags.base === undefined ? undefined : baseProblem(root, setupFlags.base);
  if (problem) throw new Error(problem);
  if (setupFlags.delivery === 'github') checkGithubAuthor(root);
  // Refuse early during a run, but do not hold the lock while questions are open.
  acquireRunLock(root).release();

  const file = configPath(root);
  const before = fs.readFileSync(file, 'utf8');
  const detection = await (deps.detect ?? detectSetup)(root);
  sayFound(describeDetection(detection), out);

  let answers = withFlags(current, setupFlags, detection);
  const prompter = interactivePrompter(flags, deps);
  if (prompter) {
    const chosen = await runWizard(
      {
        detection,
        flags: setupFlags,
        initial: answers,
        askRules: false,
        gitAuthorSet: gitIdentity(root) === 'set',
        githubProblems: () => githubProblems(root),
        validateBase: (name) => baseProblem(root, name),
        reviewText: (next) => diffLines(before, updateConfigText(before, next)).join('\n') || 'Nothing changes.',
      },
      prompter,
    );
    if (!chosen) {
      out('Nothing was written.');
      return 1;
    }
    answers = chosen;
  }

  if (answers.mode === 'session' && (setupFlags.modelFast ?? setupFlags.modelSmart ?? setupFlags.modelVision)) {
    out('  ! Model ids count only with --mode cli. In chat mode, the model that you select in each chat does the work.');
  }
  const after = updateConfigText(before, answers);
  if (after === before) {
    out('Nothing to change.');
    return 0;
  }
  const lock = acquireRunLock(root);
  try {
    if (fs.readFileSync(file, 'utf8') !== before) {
      throw new Error(`${CONFIG_REL} changed while init was running. Nothing was written. Run it again.`);
    }
    writeFileAtomic(file, after);
  } finally {
    lock.release();
  }
  out(`Updated ${CONFIG_REL}:`);
  for (const line of diffLines(before, after)) out(`  ${line}`);
  out('Existing jobs keep the config they were created with. Review and commit the file yourself.');
  if (current.mode !== answers.mode) sayWhoRuns(answers, out);
  await reportDoctor(root, detection, out, deps);
  return 0;
}

function withFlags(current: SetupAnswers, flags: SetupFlags, detection: Detection): SetupAnswers {
  const answers = structuredClone(current);
  if (flags.harness && flags.harness !== answers.defaultHarness) {
    answers.defaultHarness = flags.harness;
    const found = detection.harnesses.find((h) => h.name === flags.harness);
    if (found && !answers.harnesses.some((h) => h.name === flags.harness)) {
      answers.harnesses.push({ name: flags.harness, models: { ...recommendedModels(found) } });
    }
  }
  const models = answers.harnesses.find((h) => h.name === answers.defaultHarness)?.models;
  if (models) {
    models.fast = flags.modelFast ?? models.fast;
    models.smart = flags.modelSmart ?? models.smart;
    models.vision = flags.modelVision ?? models.vision;
  }
  answers.mode = flags.mode ?? answers.mode;
  if (flags.designTool && designFor(flags.designTool).tool !== answers.design.tool) answers.design = designFor(flags.designTool);
  answers.delivery = flags.delivery ?? answers.delivery;
  answers.baseBranch = flags.base?.trim() ?? answers.baseBranch;
  return answers;
}

function writeProject(cwd: string, options: InitOptions, out: Out): void {
  const result = initProject(cwd, options);
  out(`ds-factory initialized in ${result.repoRoot}`);
  out(`  config: ${result.configCreated ? 'created .ds-factory/config.yaml' : '.ds-factory/config.yaml kept'}`);
  out(`  references: ${result.referencesCreated ? 'created docs/references/README.md' : 'docs/references/README.md kept'}`);
  out(`  briefs: ${result.briefsCreated ? 'created docs/briefs/' : 'docs/briefs/ kept'}`);
  out(`  .gitignore: ${result.gitignoreUpdated.length ? `added ${result.gitignoreUpdated.join(', ')}` : 'already up to date'}`);
  out(`  git: ${result.committed ? 'initial commit created' : 'no commit created'}`);
  if (result.labels) out('  GitHub labels: ready');
  for (const note of result.notes) out(`  - ${note}`);
}

/** The files are written either way, so problems are listed but do not fail init. */
async function reportDoctor(cwd: string, detection: Detection, out: Out, deps: SetupDeps): Promise<void> {
  const problems = runDoctor(cwd, detection.harnesses, await missingHere(cwd, deps)).checks.filter((c) => c.status !== 'ok');
  if (problems.length === 0) out('Doctor: OK');
  else out('Fix these before the first run ("npx ds-factory doctor" checks again):');
  for (const c of problems) out(`[${c.status.toUpperCase().padEnd(5)}] ${c.name}: ${c.detail}`);
}

/** What the configured technology needs and this computer does not have. A broken config is reported by doctor itself. */
export async function missingHere(cwd: string, deps: SetupDeps): Promise<Missing[]> {
  try {
    const root = repoRootOf(cwd);
    return await findMissing(loadConfig(root), root, deps.readiness);
  } catch {
    return [];
  }
}

/** What `doctor` needs to know about the configured harnesses. A broken config is reported by doctor itself. */
export async function detectForDoctor(cwd: string, deps: SetupDeps): Promise<HarnessDetection[]> {
  if (!isGitRepo(cwd)) return [];
  const root = repoRootOf(cwd);
  if (deps.detect) return (await deps.detect(root)).harnesses;
  try {
    return await detectConfigured(loadConfig(root), root);
  } catch {
    return [];
  }
}
