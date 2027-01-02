import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, readJson } from './fs.js';
import { SKILL_BRIEFS } from './skillBriefs.js';
import { hashFileMap, listFilesRecursive, sha256File, sha256TextFileNormalized } from './hash.js';
import { STACKS, stackOf } from './stacks.js';
import type { Role, StackId } from './types.js';

export function packageRoot(): string {
  return path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
}

const ROLE_SKILLS: Record<Role, string[]> = {
  intake: [],
  // No design skill here: with ui-research the planner picked sizes, spacing and motion itself.
  planner: [],
  designer: ['ui-research', 'frontend-design', 'emil-design-eng'],
  'spec-writer': ['to-spec'],
  builder: ['frontend-ui-engineering', 'context7-cli'],
  'reviewer-code': ['code-review-and-quality'],
  'reviewer-design': ['web-design-guidelines', 'accessibility'],
  approver: [],
};

export function skillsForRole(role: Role, opts: { react?: boolean; stack?: StackId } = {}): string[] {
  // web-design-guidelines checks HTML and CSS, and a Flutter app has none.
  const names = ROLE_SKILLS[role].filter((name) => opts.stack !== 'flutter' || name !== 'web-design-guidelines');
  if (role === 'builder' || role === 'reviewer-code') names.push(...(stackOf(opts.stack)?.skills ?? []));
  if (role === 'builder' && opts.react) names.push('vercel-react-best-practices');
  return [...new Set(names)];
}

interface SkillLockEntry {
  repo: string;
  commit: string;
  license: string;
  treeHash: string;
}

interface SkillsLock {
  version: number;
  skills: Record<string, SkillLockEntry>;
}

function skillsLockPath(root = packageRoot()): string {
  return path.join(root, 'skills.lock.json');
}

function computeSkillTreeHash(skillDir: string): string {
  const files: Record<string, string> = {};
  for (const rel of listFilesRecursive(skillDir)) {
    files[rel] = sha256TextFileNormalized(path.join(skillDir, rel));
  }
  return hashFileMap(files);
}

function computeSkillTreeHashRaw(skillDir: string): string {
  const files: Record<string, string> = {};
  for (const rel of listFilesRecursive(skillDir)) {
    files[rel] = sha256File(path.join(skillDir, rel));
  }
  return hashFileMap(files);
}

function loadSkillsLock(root = packageRoot()): SkillsLock {
  const file = skillsLockPath(root);
  if (!fs.existsSync(file)) throw new Error('skills.lock.json is missing from the ds-factory package');
  return readJson<SkillsLock>(file);
}

export function verifySkillPins(root = packageRoot()): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  let lock: SkillsLock;
  try {
    lock = loadSkillsLock(root);
  } catch (err) {
    return { ok: false, errors: [(err as Error).message] };
  }
  const required = new Set<string>([...Object.values(ROLE_SKILLS).flat(), ...STACKS.flatMap((s) => s.skills)]);
  required.add('vercel-react-best-practices');
  for (const name of required) {
    const entry = lock.skills[name];
    const dir = path.join(root, 'skills', name);
    if (!entry) {
      errors.push(`skill ${name} is not pinned in skills.lock.json`);
      continue;
    }
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
      errors.push(`skill ${name} is missing skills/${name}/SKILL.md`);
      continue;
    }
    try {
      const actual = computeSkillTreeHash(dir);
      const actualRaw = computeSkillTreeHashRaw(dir);
      if (actual !== entry.treeHash && actualRaw !== entry.treeHash) {
        errors.push(`skill ${name} hash mismatch (edited or incomplete)`);
      }
    } catch (err) {
      errors.push(`skill ${name}: ${(err as Error).message}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export interface PreparedSkill {
  name: string;
  dir: string;
  text: string;
  /** `text` is a short version; the full one is SKILL.md in `dir`. */
  short?: boolean;
}

/** Copy selected skill folders into the job folder and return the text for the prompt: short, with the full skill as a file. */
export function prepareRoleSkills(
  role: Role,
  jobDir: string,
  opts: { react?: boolean; stack?: StackId; root?: string } = {},
): PreparedSkill[] {
  const root = opts.root ?? packageRoot();
  const out: PreparedSkill[] = [];
  for (const name of skillsForRole(role, opts)) {
    const src = path.join(root, 'skills', name);
    const skillMd = path.join(src, 'SKILL.md');
    if (!fs.existsSync(skillMd)) throw new Error(`Vendored skill "${name}" is missing from the ds-factory package`);
    const dest = path.join(jobDir, 'skills', name);
    ensureDir(dest);
    fs.cpSync(src, dest, { recursive: true });
    const brief = SKILL_BRIEFS[name];
    out.push(brief ? { name, dir: dest, text: brief, short: true } : { name, dir: dest, text: fs.readFileSync(skillMd, 'utf8') });
  }
  return out;
}

export function detectReact(worktree: string, projectRoot = '.'): boolean {
  const pkg = path.join(worktree, projectRoot, 'package.json');
  if (!fs.existsSync(pkg)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    return Boolean(parsed.dependencies?.react || parsed.devDependencies?.react || parsed.peerDependencies?.react);
  } catch {
    return false;
  }
}
