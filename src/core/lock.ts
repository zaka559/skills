import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ensureDir } from './fs.js';
import { JOBS_REL } from './config.js';

interface LockData {
  pid: number;
  token: string;
  startedAt: string;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface LockHandle {
  path: string;
  release(): void;
}

/** Remove a dead lock. Renaming first means two waiters cannot both take it, or delete a fresh one. */
function clearStaleLock(lockPath: string, expected: string): boolean {
  const aside = `${lockPath}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.renameSync(lockPath, aside);
    const ours = fs.readFileSync(aside, 'utf8') === expected;
    if (!ours) fs.linkSync(aside, lockPath); // someone else re-locked in between: put it back
    fs.unlinkSync(aside);
    return ours;
  } catch {
    return false;
  }
}

/** A lock without readable content may still be being written; only an old one is dead. */
const CORRUPT_LOCK_MS = 10_000;

function tryAcquireLock(lockPath: string): LockHandle | null {
  ensureDir(path.dirname(lockPath));
  const data: LockData = { pid: process.pid, token: randomBytes(8).toString('hex'), startedAt: new Date().toISOString() };
  try {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify(data));
    } finally {
      fs.closeSync(fd);
    }
    return {
      path: lockPath,
      release() {
        try {
          const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockData;
          if (cur.token === data.token) fs.unlinkSync(lockPath);
        } catch {
          /* already gone */
        }
      },
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    let raw: string;
    let ageMs: number;
    try {
      raw = fs.readFileSync(lockPath, 'utf8');
      ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
    } catch {
      return null; // released just now; the caller retries
    }
    let dead: boolean;
    try {
      dead = !isPidAlive((JSON.parse(raw) as LockData).pid);
    } catch {
      dead = ageMs > CORRUPT_LOCK_MS;
    }
    return dead && clearStaleLock(lockPath, raw) ? tryAcquireLock(lockPath) : null;
  }
}

function runLockPath(repoRoot: string): string {
  return path.join(repoRoot, JOBS_REL, '.run.lock');
}

export function acquireRunLock(repoRoot: string): LockHandle {
  const handle = tryAcquireLock(runLockPath(repoRoot));
  if (!handle) {
    throw new Error(
      `Another "ds-factory run" is already active in this repository. If none is running, delete ${path.join(JOBS_REL, '.run.lock')}.`,
    );
  }
  return handle;
}

/** Read-only: true while a live process holds the lock. */
function isHeld(lockPath: string): boolean {
  try {
    return isPidAlive((JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockData).pid);
  } catch {
    return false;
  }
}

/** The process that runs this job now. Both locks must name it, so that no other program is meant. */
export function runPidOf(repoRoot: string, jobDir: string): number | undefined {
  const pid = (file: string): number | undefined => {
    try {
      return isHeld(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as LockData).pid : undefined;
    } catch {
      return undefined;
    }
  };
  const run = pid(runLockPath(repoRoot));
  return run !== undefined && run === pid(path.join(jobDir, '.lock')) ? run : undefined;
}

export function isRunActive(repoRoot: string): boolean {
  return isHeld(runLockPath(repoRoot));
}

/** True while a run, or a decision of the person, works on this job. */
export function isJobLocked(jobDir: string): boolean {
  return isHeld(path.join(jobDir, '.lock'));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Async variant: holds the lock across awaited work (agents, CLI/dashboard mutations). */
export async function withJobLockAsync<T>(jobDir: string, fn: () => Promise<T>, waitMs = 15_000): Promise<T> {
  const lockPath = path.join(jobDir, '.lock');
  const deadline = Date.now() + waitMs;
  for (;;) {
    const handle = tryAcquireLock(lockPath);
    if (handle) {
      try {
        return await fn();
      } finally {
        handle.release();
      }
    }
    if (Date.now() >= deadline) throw new Error('Job is busy (another ds-factory process is working on it)');
    await sleep(40);
  }
}
