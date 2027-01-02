import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJson, writeJsonAtomic } from './fs.js';
import type { Job, JobType, ProjectConfig } from './types.js';
import { JOBS_REL, WORKTREES_REL } from './config.js';

/** Without a type a job keeps all its design approvals. */
export function jobType(job: Pick<Job, 'type'>): JobType {
  return job.type ?? 'design';
}

function jobsDir(repoRoot: string): string {
  return path.join(repoRoot, JOBS_REL);
}

export function jobDir(repoRoot: string, jobId: string): string {
  return path.join(jobsDir(repoRoot), jobId);
}

function slugify(text: string, maxLen = 40): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[^\x00-\x7F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return slug || 'job';
}

export function nextJobId(repoRoot: string, title: string): string {
  const dir = jobsDir(repoRoot);
  let max = 0;
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const m = entry.name.match(/^(\d{4})-/);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return `${String(max + 1).padStart(4, '0')}-${slugify(title)}`;
}

export function saveJob(repoRoot: string, job: Job): void {
  job.updatedAt = new Date().toISOString();
  const dir = jobDir(repoRoot, job.id);
  ensureDir(dir);
  writeJsonAtomic(path.join(dir, 'job.json'), job);
}

export function loadJob(repoRoot: string, jobId: string): Job {
  const file = path.join(jobDir(repoRoot, jobId), 'job.json');
  // Ids come from the dashboard URL too: a single folder name only.
  if (!/^[\w-][\w.-]*$/.test(jobId) || !fs.existsSync(file)) throw new Error(`Unknown job "${jobId}"`);
  return readJson<Job>(file);
}

export function listJobs(repoRoot: string): Job[] {
  const dir = jobsDir(repoRoot);
  if (!fs.existsSync(dir)) return [];
  const jobs: Job[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, 'job.json');
    if (!fs.existsSync(file)) continue;
    try {
      jobs.push(readJson<Job>(file));
    } catch {
      /* skip unreadable */
    }
  }
  return jobs.sort((a, b) => a.id.localeCompare(b.id));
}

export function resolveJob(repoRoot: string, query: string): Job {
  const jobs = listJobs(repoRoot);
  const q = query.trim();
  if (!q) throw new Error('Job id is required');
  // Job ids are zero-padded, so "0001" is always a job id and only "1" can mean issue #1.
  if (/^[1-9]\d*$/.test(q)) {
    const byIssue = jobs.find((j) => j.issue === Number(q));
    const byId = jobs.find((j) => j.id.startsWith(`${q}-`));
    if (byIssue && byId && byIssue.id !== byId.id) {
      throw new Error(`Ambiguous job "${q}": issue #${q} is ${byIssue.id}, job id is ${byId.id}. Use the full id or "#${q}".`);
    }
    if (byIssue) return byIssue;
  }
  const exact = jobs.find((j) => j.id === q);
  if (exact) return exact;
  const prefixed = jobs.filter((j) => j.id.startsWith(q));
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) throw new Error(`Ambiguous job "${q}": ${prefixed.map((j) => j.id).join(', ')}`);
  const byIssuePrefix = q.startsWith('#') ? jobs.find((j) => j.issue === Number(q.slice(1))) : undefined;
  if (byIssuePrefix) return byIssuePrefix;
  throw new Error(`Unknown job "${q}"`);
}

interface NewJobInput {
  id: string;
  title: string;
  source: 'github' | 'local';
  issue?: number;
  issueUrl?: string;
  baseBranch: string;
  baseSha: string;
  worktree: string;
  branch: string;
  config: ProjectConfig;
  deliveryMode: 'github' | 'local';
  /** Chosen by the person. */
  type?: JobType;
  references?: string;
  motif?: string;
}

export function createJob(repoRoot: string, input: NewJobInput): Job {
  const now = new Date().toISOString();
  const job: Job = {
    id: input.id,
    title: input.title,
    source: input.source,
    ...(input.issue !== undefined ? { issue: input.issue } : {}),
    ...(input.issueUrl ? { issueUrl: input.issueUrl } : {}),
    stage: 'intake',
    createdAt: now,
    updatedAt: now,
    baseBranch: input.baseBranch,
    baseSha: input.baseSha,
    branch: input.branch,
    worktree: input.worktree,
    config: input.config,
    deliveryMode: input.deliveryMode,
    ...(input.type ? { type: input.type, typeBy: 'you' as const } : {}),
    ...(input.references ? { references: input.references } : {}),
    ...(input.motif ? { motif: input.motif } : {}),
    taskIndex: 0,
    taskApprovals: {},
    round: 1,
    feedbackCount: 0,
    redesignCount: 0,
    metrics: [],
  };
  const dir = jobDir(repoRoot, job.id);
  ensureDir(dir);
  saveJob(repoRoot, job);
  return job;
}

export function worktreePath(repoRoot: string, jobId: string): string {
  return path.join(repoRoot, WORKTREES_REL, jobId);
}

/** Resolve a path inside a directory, rejecting escapes and absolute paths. */
export function safeJoin(root: string, rel: string): string {
  if (typeof rel !== 'string' || rel.includes('\0')) throw new Error('Invalid path');
  const normalized = rel.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) throw new Error('Absolute path rejected');
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, normalized);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    throw new Error('Path escapes allowed directory');
  }
  return resolved;
}
