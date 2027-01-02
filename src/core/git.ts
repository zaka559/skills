import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './fs.js';
import { sha256File } from './hash.js';
import { WORKTREES_REL } from './config.js';
import type { ProjectConfig } from './types.js';

interface GitResult {
  stdout: string;
  stderr: string;
  status: number;
}

export function git(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): GitResult {
  // The default 1 MB buffer would kill git on large diffs and look like an empty result.
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const stdout = (res.stdout ?? '').toString();
  const stderr = (res.stderr ?? '').toString();
  const status = res.status ?? 1;
  if (status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${status}): ${stderr.trim() || stdout.trim()}`);
  }
  return { stdout, stderr, status };
}

export function gitOut(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): string {
  return git(cwd, args, opts).stdout.trim();
}

export function isGitRepo(cwd: string): boolean {
  try {
    return gitOut(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true';
  } catch {
    return false;
  }
}

export function repoRootOf(cwd: string): string {
  return gitOut(cwd, ['rev-parse', '--show-toplevel']);
}

export function hasHead(cwd: string): boolean {
  return git(cwd, ['rev-parse', '--verify', 'HEAD'], { allowFail: true }).status === 0;
}

export function branchExists(repoRoot: string, branch: string): boolean {
  return git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).status === 0;
}

function detectBaseBranch(repoRoot: string): string {
  const originHead = gitOut(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
    allowFail: true,
  });
  if (originHead) {
    const name = originHead.replace(/^origin\//, '');
    if (name) return name;
  }
  for (const candidate of ['main', 'master']) {
    if (branchExists(repoRoot, candidate)) {
      return candidate;
    }
  }
  const current = gitOut(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true });
  if (current && current !== 'HEAD') return current;
  return 'main';
}

export function resolveBaseBranch(repoRoot: string, config: Pick<ProjectConfig, 'base_branch'>): string {
  if (config.base_branch && config.base_branch !== 'auto') {
    if (!branchExists(repoRoot, config.base_branch)) {
      throw new Error(
        `Base branch "${config.base_branch}" from .ds-factory/config.yaml does not exist locally. Create it (for example "git switch -c ${config.base_branch}") or set base_branch: auto.`,
      );
    }
    return config.base_branch;
  }
  return detectBaseBranch(repoRoot);
}

export function currentBranch(cwd: string): string {
  return gitOut(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

/** Commit author for local-only projects on a machine without a git identity. */
const PLACEHOLDER_AUTHOR = { name: 'ds-factory', email: 'ds-factory@localhost' };

export function gitIdentity(repoRoot: string): 'set' | 'placeholder' | 'missing' {
  const name = gitOut(repoRoot, ['config', 'user.name'], { allowFail: true });
  const email = gitOut(repoRoot, ['config', 'user.email'], { allowFail: true });
  if (!name || !email) return 'missing';
  return email === PLACEHOLDER_AUTHOR.email ? 'placeholder' : 'set';
}

/** Written to this repository's own config, so job worktrees and agent commits use it too. */
export function setPlaceholderAuthor(repoRoot: string): void {
  git(repoRoot, ['config', '--local', 'user.name', PLACEHOLDER_AUTHOR.name]);
  git(repoRoot, ['config', '--local', 'user.email', PLACEHOLDER_AUTHOR.email]);
}

interface WorktreeRequest {
  repoRoot: string;
  worktreeRel: string;
  branch: string;
  baseSha: string;
}

export function createWorktree(req: WorktreeRequest): string {
  const abs = path.join(req.repoRoot, req.worktreeRel);
  ensureDir(path.dirname(abs));
  if (fs.existsSync(abs)) {
    // Reuse only if it is already this job's clean worktree.
    throw new Error(`Worktree path already exists: ${req.worktreeRel}`);
  }
  git(req.repoRoot, ['worktree', 'add', '-b', req.branch, abs, req.baseSha]);
  return abs;
}

/**
 * Make sure the job worktree exists and is a real worktree. A plain folder is refused:
 * git would walk up and run the job's commands in the main checkout.
 */
export function ensureWorktree(req: WorktreeRequest): void {
  const abs = path.join(req.repoRoot, req.worktreeRel);
  if (fs.existsSync(abs)) {
    const top = gitOut(abs, ['rev-parse', '--show-toplevel'], { allowFail: true });
    if (top && fs.realpathSync.native(top) === fs.realpathSync.native(abs)) return;
    throw new Error(`${req.worktreeRel} exists but is not a git worktree. Move it away, then retry.`);
  }
  git(req.repoRoot, ['worktree', 'prune'], { allowFail: true });
  if (branchExists(req.repoRoot, req.branch)) git(req.repoRoot, ['worktree', 'add', abs, req.branch]);
  else createWorktree(req);
}

export function removeWorktree(repoRoot: string, worktreeRel: string, branch: string): void {
  const abs = path.resolve(repoRoot, worktreeRel);
  // This deletes recursively, so a damaged job.json must never point it at anything else.
  const roots = [WORKTREES_REL, '.worktrees'].map((rel) => path.resolve(repoRoot, rel) + path.sep);
  if (!roots.some((root) => abs.startsWith(root))) {
    throw new Error(`Refusing to remove "${worktreeRel}": it is outside ${WORKTREES_REL}`);
  }
  if (fs.existsSync(abs)) {
    git(repoRoot, ['worktree', 'remove', '--force', abs], { allowFail: true });
  }
  if (fs.existsSync(abs)) fs.rmSync(abs, { recursive: true, force: true });
  git(repoRoot, ['worktree', 'prune'], { allowFail: true });
  git(repoRoot, ['branch', '-D', branch], { allowFail: true });
}

export interface TreeState {
  head: string;
  branch: string;
  /** Path of every changed or new file, with a hash of its content. Files that git ignores are left out. */
  files: Record<string, string>;
}

function contentOf(file: string): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 'deleted';
  if (stat.isSymbolicLink()) return `symlink:${fs.readlinkSync(file)}`;
  return stat.isFile() ? sha256File(file) : 'folder';
}

/** Compared by content: "git status" alone looks the same after a second edit of a changed file. */
export function treeState(cwd: string): TreeState {
  const files: Record<string, string> = {};
  // No optional locks: the person may be using git in the same folder.
  const status = git(cwd, ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']).stdout;
  for (const entry of status.split('\0')) {
    if (entry) files[entry.slice(3)] = contentOf(path.join(cwd, entry.slice(3)));
  }
  return {
    head: gitOut(cwd, ['rev-parse', 'HEAD'], { allowFail: true }),
    branch: gitOut(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }),
    files,
  };
}

export function sameTree(a: TreeState, b: TreeState): boolean {
  const paths = new Set([...Object.keys(a.files), ...Object.keys(b.files)]);
  return a.head === b.head && a.branch === b.branch && [...paths].every((p) => a.files[p] === b.files[p]);
}

/**
 * Save everything that differs from a commit as a patch, then return a job worktree to that commit.
 * Files that git ignores stay. Throws before anything is lost when it cannot do this safely.
 */
export function restoreWorktree(cwd: string, to: { head: string; branch: string }, patchFile: string): void {
  const [gitDir, commonDir] = ['--git-dir', '--git-common-dir'].map((flag) => path.resolve(cwd, gitOut(cwd, ['rev-parse', flag])));
  if (gitDir === commonDir) throw new Error('refusing to restore the main checkout');
  const branch = currentBranch(cwd);
  if (branch !== to.branch) throw new Error(`the worktree is on "${branch}", not on "${to.branch}"`);
  ensureDir(path.dirname(patchFile));
  git(cwd, ['add', '-A']);
  git(cwd, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', `--output=${path.resolve(patchFile)}`, to.head]);
  if (!fs.existsSync(patchFile)) throw new Error('the changes could not be saved');
  git(cwd, ['reset', '--hard', to.head]);
  git(cwd, ['clean', '-fd']);
  const left = Object.keys(treeState(cwd).files);
  if (left.length > 0) throw new Error(`these files could not be removed: ${left.join(', ')}`);
}

export function headSha(cwd: string): string {
  return gitOut(cwd, ['rev-parse', 'HEAD']);
}

/** Throws when git fails: "could not check" must never read as "clean". */
export function worktreeClean(cwd: string): boolean {
  return gitOut(cwd, ['status', '--porcelain']) === '';
}

/** Like above, but new files that git does not know yet do not count: a merge leaves them alone. */
export function trackedClean(cwd: string): boolean {
  return gitOut(cwd, ['status', '--porcelain', '--untracked-files=no']) === '';
}

export function isAncestor(cwd: string, sha: string, ref: string): boolean {
  return git(cwd, ['merge-base', '--is-ancestor', sha, ref], { allowFail: true }).status === 0;
}

export function hasNewCommits(cwd: string, baseSha: string): boolean {
  // Count only commits made on the job branch since it diverged from base.
  // If base was merged in during delivery, the merge-base moves to the new base.
  const mergeBase = gitOut(cwd, ['merge-base', baseSha, 'HEAD'], { allowFail: true });
  if (!mergeBase) {
    return Number(gitOut(cwd, ['rev-list', '--count', `${baseSha}..HEAD`], { allowFail: true }) || '0') > 0;
  }
  const count = Number(gitOut(cwd, ['rev-list', '--count', `${mergeBase}..HEAD`], { allowFail: true }) || '0');
  return count > 0;
}

/** Bring the job branch up to date with `ref`. Returns the base commit it now contains. Throws on conflict. */
export function mergeBaseInto(worktreeCwd: string, ref: string): string {
  const baseSha = gitOut(worktreeCwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (isAncestor(worktreeCwd, baseSha, 'HEAD')) return baseSha;
  const res = git(worktreeCwd, ['merge', '--no-edit', '-m', `Merge ${ref} into job branch`, baseSha], { allowFail: true });
  if (res.status !== 0) {
    git(worktreeCwd, ['merge', '--abort'], { allowFail: true });
    throw new Error(`Merging ${ref} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return baseSha;
}

export function mergeBaseRemote(repoRoot: string, worktreeCwd: string, baseBranch: string): string {
  const refspec = `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`;
  const fetched = git(repoRoot, ['fetch', 'origin', refspec], { allowFail: true });
  if (fetched.status !== 0) throw new Error(`git fetch origin ${baseBranch} failed: ${fetched.stderr.trim()}`);
  return mergeBaseInto(worktreeCwd, `refs/remotes/origin/${baseBranch}`);
}

export function localMerge(repoRoot: string, commit: string, message: string): void {
  const res = git(repoRoot, ['merge', '--no-ff', commit, '-m', message], { allowFail: true });
  if (res.status !== 0) {
    git(repoRoot, ['merge', '--abort'], { allowFail: true });
    throw new Error(`Local merge failed: ${(res.stderr || res.stdout).trim()}`);
  }
}
