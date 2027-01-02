import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_REL, loadConfig } from '../core/config.js';
import { createJob, jobDir, nextJobId, worktreePath } from '../core/jobs.js';
import { gitOut, isGitRepo, repoRootOf, resolveBaseBranch } from '../core/git.js';
import { writeFileAtomic } from '../core/fs.js';
import { BOARD_DIR, folderOfBrief } from '../core/references.js';
import { githubProblems, resolveDeliveryMode } from '../sources/github.js';
import { boardName, loadBoard, type Board } from '../sources/motif.js';
import type { Job, JobType } from '../core/types.js';

function titleFromContent(content: string, fallback: string): string {
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = line.replace(/^#+\s*/, '').trim();
    if (heading) return heading.slice(0, 100);
  }
  return fallback;
}

/** Like createBriefJob, and with the Motif board when the brief names one. It is read first, so that a problem leaves no job behind. */
export async function createJobFromBrief(cwd: string, file: string, title?: string, type?: JobType): Promise<Job> {
  const abs = path.resolve(cwd, file);
  const name = fs.statSync(abs, { throwIfNoEntry: false })?.isFile() ? boardName(fs.readFileSync(abs, 'utf8')) : undefined;
  return createBriefJob(cwd, file, title, type, name === undefined ? undefined : await loadBoard(name));
}

/** Create a local job from a brief file. Returns the new job. */
function createBriefJob(cwd: string, file: string, title?: string, type?: JobType, board?: Board): Job {
  if (!isGitRepo(cwd)) throw new Error('Not inside a git repository. Run "ds-factory init" first.');
  const repoRoot = repoRootOf(cwd);
  const config = loadConfig(repoRoot);
  const absFile = path.resolve(cwd, file);
  if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
    throw new Error(`Brief file not found: ${file}`);
  }
  const content = fs.readFileSync(absFile, 'utf8');
  if (!content.trim()) throw new Error(`Brief file is empty: ${file}`);
  const references = folderOfBrief(repoRoot, absFile);
  const deliveryMode = resolveDeliveryMode(repoRoot, config);
  if (deliveryMode === 'github') {
    const problems = githubProblems(repoRoot);
    if (problems.length > 0) {
      throw new Error(`GitHub delivery needs ${problems.join('; ')}. To work without GitHub, set "delivery: local" in ${CONFIG_REL}.`);
    }
  }
  const jobTitle = (title?.trim() || titleFromContent(content, path.basename(absFile))).slice(0, 120);
  const baseBranch = resolveBaseBranch(repoRoot, config);
  const baseSha = gitOut(repoRoot, ['rev-parse', baseBranch]);
  const id = nextJobId(repoRoot, jobTitle);
  const job = createJob(repoRoot, {
    id,
    title: jobTitle,
    source: 'local',
    baseBranch,
    baseSha,
    worktree: path.relative(repoRoot, worktreePath(repoRoot, id)).replace(/\\/g, '/'),
    branch: `ds-factory/${id}`,
    config,
    deliveryMode,
    ...(type ? { type } : {}),
    ...(references ? { references } : {}),
    ...(board ? { motif: board.name } : {}),
  });
  if (board) {
    const dir = path.join(jobDir(repoRoot, job.id), BOARD_DIR);
    fs.mkdirSync(dir);
    for (const f of board.files) fs.writeFileSync(path.join(dir, f.name), f.data);
  }
  writeFileAtomic(path.join(jobDir(repoRoot, job.id), 'brief.md'), content);
  return job;
}
