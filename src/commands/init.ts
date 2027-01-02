import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, writeFileAtomic } from '../core/fs.js';
import { detectProject } from '../setup/detect.js';
import { defaultAnswers, renderConfig, renderRules } from '../setup/render.js';
import type { SetupAnswers } from '../setup/types.js';
import { BRIEFS_REL, CONFIG_REL, DESIGNS_REL, REFERENCES_REL, RULES_REL, configPath, loadConfig } from '../core/config.js';
import { branchExists, currentBranch, git, gitIdentity, hasHead, isGitRepo, repoRootOf, setPlaceholderAuthor } from '../core/git.js';
import { ensureLabels, githubProblems, NEEDS_AUTHOR } from '../sources/github.js';
import { chooseNew, projectFor, stackOf } from '../core/stacks.js';
import type { ProjectSection, ProjectType } from '../core/types.js';

export interface InitOptions {
  new?: boolean;
  type?: ProjectType;
  stack?: string;
  delivery?: 'auto' | 'github' | 'local';
  base?: string;
  /** Left out = placeholder models and detected project commands. */
  answers?: SetupAnswers;
}

interface InitResult {
  repoRoot: string;
  configCreated: boolean;
  referencesCreated: boolean;
  briefsCreated: boolean;
  gitignoreUpdated: string[];
  committed: boolean;
  labels: boolean;
  notes: string[];
}

const GITIGNORE_ENTRIES = ['/.ds-factory/jobs/', '/.ds-factory/worktrees/', '/node_modules/', '/docs/handoff-current.md'];

export const REFERENCES_README = `# ds-factory references (mood board)

This folder is user-managed and read-only for agents.

Suggested structure:
- brand/        (logo, brand guide, colors, typography)
- inspiration/  (screenshots, competitor refs, UI examples)
- exports/      (exports from design tools, PDFs)
- notes.md      (links and notes)

Rules:
- Put logo/brand assets and design references here before running jobs.
- Every job reads these folders. For pictures of one job only, make a folder with a brief.md and its pictures,
  for example landing-page/, and run: npx ds-factory brief docs/references/landing-page/brief.md
- The planner/designer read these files as inspiration and record what they used.
- ds-factory hashes this folder before/after every agent run. If it changes during a run, the job stops in \`needs-human\`.
- Do not put secrets or credentials here.
`;

const BRIEFS_README = `# Briefs

Put human-written job briefs here (Markdown).

Example:
- docs/briefs/landing-page.md

Create a job with:
\`npx ds-factory brief docs/briefs/landing-page.md\`
`;

const DESIGNS_README = `# Designs

After a delivery, ds-factory copies the approved pages of ds-designer to docs/designs/<job-id>/, and later jobs go on with that look. Commit them to keep them with the project. Your own exports and links can be here too.

Runtime/approval design artifacts live in:
- .ds-factory/jobs/<job-id>/design/T*/notes.md
- .ds-factory/jobs/<job-id>/design/T*/previews/
- .ds-factory/jobs/<job-id>/design/T*/ (the design itself: HTML pages of ds-designer, or .pen files)

Recommended:
- ds-designer (default): the pages in the job folder are the design. Open them live from the dashboard.
- Penpot: keep the design there, with its link in notes.md.
- Pen.dev/.pen: keep editable .pen in the job design task folder; optionally copy exports here.
`;

const AGENTS_TEMPLATE = `# AGENTS.md

## Communication
- Short, direct answers. No filler, no long recaps.
- State result first, then key evidence/next step.

## Project
- Read \`docs/rules.md\` before design/build work.
- Runtime state: \`.ds-factory/\`. Human docs/refs: \`docs/\`.
- Do not write \`docs/references/**\` or \`.ds-factory/config.yaml\`.

## Coding conventions
- Follow \`docs/rules.md\` (source of truth for project conventions).
- Add project-specific agent/workflow rules here when needed.

## Quality
- Run relevant checks before claiming done.
- Keep diffs small and in scope.
`;

const CLAUDE_TEMPLATE = `Read AGENTS.md and docs/rules.md before working.
`;

function updateGitignore(cwd: string): string[] {
  const file = path.join(cwd, '.gitignore');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const added: string[] = [];
  for (const entry of GITIGNORE_ENTRIES) {
    const equivalents = entry === '/node_modules/' ? ['/node_modules/', '/node_modules', 'node_modules/', 'node_modules'] : [entry];
    if (!lines.some((l) => equivalents.includes(l.trim()))) added.push(entry);
  }
  if (added.length > 0) {
    const sep = existing && !existing.endsWith('\n') ? '\n' : '';
    const block = `${existing ? existing + sep : ''}${existing ? '' : '# ds-factory runtime state and dependencies\n'}${added.join('\n')}\n`;
    fs.writeFileSync(file, block, 'utf8');
  }
  return added;
}

/** An existing config is never overwritten, so its delivery setting wins over the option. */
function configuredDelivery(repoRoot: string): 'auto' | 'github' | 'local' | undefined {
  try {
    return loadConfig(repoRoot).delivery;
  } catch {
    return undefined;
  }
}

/** What is wrong with a base branch name, or undefined when jobs can use it. */
export function baseProblem(root: string, name: string): string | undefined {
  const base = name.trim();
  if (!base || /\s/.test(base)) return '--base must be a branch name without whitespace';
  if (base === 'auto') return undefined;
  if (base.startsWith('-') || git(root, ['check-ref-format', '--branch', base], { allowFail: true }).status !== 0) {
    return `"${base}" is not a valid branch name`;
  }
  // A repository without commits gets the branch from init.
  if (isGitRepo(root) && hasHead(root) && !branchExists(root, base)) {
    return `Base branch "${base}" does not exist in this repository. Create it first (for example "git switch -c ${base}") or choose an existing branch.`;
  }
  return undefined;
}

/** Everything that can be refused before anything is written. */
export function checkInitOptions(cwd: string, opts: InitOptions): void {
  if (opts.new) chooseNew(opts.type, opts.stack);
  else if (opts.stack) throw new Error('--stack is only for --new: the technology of an existing project is recognized and never changed.');
  if (opts.delivery !== undefined && !['auto', 'github', 'local'].includes(opts.delivery)) throw new Error('delivery must be auto, github or local');
  const abs = path.resolve(cwd);
  ensureDir(abs);
  const base = opts.base ?? opts.answers?.baseBranch;
  const problem = base === undefined ? undefined : baseProblem(abs, base);
  if (problem) throw new Error(problem);

  const existingRoot = isGitRepo(abs) ? repoRootOf(abs) : abs;
  const delivery = configuredDelivery(existingRoot) ?? opts.delivery ?? opts.answers?.delivery;
  if (delivery === 'github') checkGithubAuthor(existingRoot);
}

/** GitHub commits must carry the user's own name. */
export function checkGithubAuthor(root: string): void {
  if (gitIdentity(root) === 'set') return;
  const gitInit = isGitRepo(root) ? '' : ' In a new folder, run "git init -b main" first.';
  throw new Error(`GitHub delivery needs ${NEEDS_AUTHOR}.${gitInit} Then rerun "ds-factory init", or use "--delivery local".`);
}

export function initProject(cwd: string, opts: InitOptions = {}): InitResult {
  checkInitOptions(cwd, opts);
  const requestedBase = (opts.base ?? opts.answers?.baseBranch)?.trim();
  const explicitBase = requestedBase && requestedBase !== 'auto' ? requestedBase : undefined;

  const abs = path.resolve(cwd);
  ensureDir(abs);
  const notes: string[] = [];

  const existingRoot = isGitRepo(abs) ? repoRootOf(abs) : abs;
  const delivery = configuredDelivery(existingRoot) ?? opts.delivery ?? opts.answers?.delivery ?? 'local';
  if (opts.delivery && opts.delivery !== delivery) {
    notes.push(`${CONFIG_REL} says "delivery: ${delivery}"; edit it there to use "${opts.delivery}".`);
  }

  // Git repo.
  let createdRepo = false;
  if (!isGitRepo(abs)) {
    git(abs, ['init', '-b', 'main']);
    createdRepo = true;
    notes.push('Initialized git repository on "main".');
  }
  const repoRoot = createdRepo ? abs : repoRootOf(abs);
  const hadHead = hasHead(repoRoot);
  const canCreateBase = createdRepo || !hadHead;

  // Existing repo with an explicit base: switch before writing anything.
  if (explicitBase && !canCreateBase) {
    if (currentBranch(repoRoot) !== explicitBase) {
      git(repoRoot, ['switch', explicitBase]);
      notes.push(`Switched to base branch "${explicitBase}".`);
    }
  }

  if (gitIdentity(repoRoot) === 'missing') {
    setPlaceholderAuthor(repoRoot);
    notes.push(
      'No git identity found, so commits in this project use the placeholder author "ds-factory". To use your own, run git config user.name and git config user.email in this folder.',
    );
  }

  // Project detection / preset.
  let project: ProjectSection;
  if (opts.new) {
    const { type, stack } = chooseNew(opts.type, opts.stack);
    project = opts.answers?.project ?? projectFor(stack, type);
    notes.push(`The builder creates the ${stackOf(project.stack ?? stack)!.label} app after you approve the design.`);
  } else if (opts.answers) {
    project = opts.answers.project;
  } else {
    const detected = detectProject(repoRoot);
    project = detected.project;
    notes.push(...detected.notes);
  }

  const answers: SetupAnswers = { ...(opts.answers ?? defaultAnswers(project)), project, delivery, baseBranch: explicitBase ?? 'auto' };

  // Write files only when missing; never overwrite.
  const configFile = configPath(repoRoot);
  let configCreated = false;
  if (fs.existsSync(configFile)) {
    notes.push(`${CONFIG_REL} already exists; left untouched.`);
    if (explicitBase) {
      notes.push(`If ${CONFIG_REL} still has base_branch: "auto", set it to "${explicitBase}" so jobs use that branch.`);
    }
  } else {
    ensureDir(path.dirname(configFile));
    writeFileAtomic(configFile, renderConfig(answers));
    configCreated = true;
  }

  const refsDir = path.join(repoRoot, REFERENCES_REL);
  ensureDir(refsDir);
  for (const sub of ['brand', 'inspiration', 'exports']) ensureDir(path.join(refsDir, sub));
  let referencesCreated = false;
  const refsReadme = path.join(refsDir, 'README.md');
  if (!fs.existsSync(refsReadme)) {
    writeFileAtomic(refsReadme, REFERENCES_README);
    referencesCreated = true;
  }
  const refsNotes = path.join(refsDir, 'notes.md');
  if (!fs.existsSync(refsNotes)) {
    writeFileAtomic(refsNotes, '# Reference notes\n\n- Add links to design files, brand guidelines, or inspiration here.\n');
  }

  const briefsDir = path.join(repoRoot, BRIEFS_REL);
  ensureDir(briefsDir);
  let briefsCreated = false;
  const briefsReadme = path.join(briefsDir, 'README.md');
  if (!fs.existsSync(briefsReadme)) {
    writeFileAtomic(briefsReadme, BRIEFS_README);
    briefsCreated = true;
  }

  const designsDir = path.join(repoRoot, DESIGNS_REL);
  ensureDir(designsDir);
  const designsReadme = path.join(designsDir, 'README.md');
  if (!fs.existsSync(designsReadme)) writeFileAtomic(designsReadme, DESIGNS_README);

  const rulesFile = path.join(repoRoot, RULES_REL);
  if (!fs.existsSync(rulesFile)) {
    ensureDir(path.dirname(rulesFile));
    writeFileAtomic(rulesFile, renderRules(answers.rules, answers.project));
  }
  const agentsFile = path.join(repoRoot, 'AGENTS.md');
  if (!fs.existsSync(agentsFile)) writeFileAtomic(agentsFile, AGENTS_TEMPLATE);
  const claudeFile = path.join(repoRoot, 'CLAUDE.md');
  if (!fs.existsSync(claudeFile)) writeFileAtomic(claudeFile, CLAUDE_TEMPLATE);

  notes.push(`References: put logo/brand assets in ${REFERENCES_REL}/brand/ and design references in ${REFERENCES_REL}/inspiration/ or ${REFERENCES_REL}/exports/.`);

  const gitignoreUpdated = updateGitignore(repoRoot);

  // Initial commit when needed (new projects, or an existing repo with no commits yet).
  let committed = false;
  if (opts.new || !hadHead) {
    git(repoRoot, ['add', '-A']);
    const staged = git(repoRoot, ['diff', '--cached', '--quiet'], { allowFail: true }).status;
    if (staged !== 0) {
      git(repoRoot, ['commit', '-m', 'chore: initialize ds-factory']);
      committed = true;
      notes.push('Created initial commit.');
    } else {
      notes.push('Nothing new to commit.');
    }
  } else {
    notes.push(`Left changes uncommitted. Review and commit ${CONFIG_REL}, ${REFERENCES_REL}/README.md, docs/ and .gitignore yourself.`);
  }

  // New repo (or one without commits yet) with an explicit base: branch off the initial commit.
  if (explicitBase && canCreateBase) {
    const from = currentBranch(repoRoot);
    if (from !== explicitBase) {
      git(repoRoot, ['switch', '-c', explicitBase]);
      notes.push(`Created and checked out base branch "${explicitBase}" from "${from}".`);
    }
  }

  let labels = false;
  if (delivery !== 'local') {
    const problems = githubProblems(repoRoot);
    if (problems.length === 0) {
      ensureLabels(repoRoot);
      labels = true;
      notes.push('Ensured GitHub labels: ds-factory, ds-factory:needs-info, ds-factory:needs-design, ds-factory:needs-human.');
    } else {
      notes.push(`GitHub delivery still needs ${problems.join('; ')}.`);
    }
  }

  return { repoRoot, configCreated, referencesCreated, briefsCreated, gitignoreUpdated, committed, labels, notes };
}
