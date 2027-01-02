import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from './hash.js';
import { CHAT_NOTES } from './messages.js';

const EXCLUDED_TOP = new Set(['logs', 'skills', 'archive']);
/** The person saves pictures here from the live view, also while agents work. */
const EXPORTS = new Set(['design/export', 'design/directions/export']);

/**
 * Snapshot the artifact files an agent could touch. job.json, locks, logs and the
 * vendored skills copied into the job folder are runtime-owned and excluded.
 */
export function snapshotArtifacts(jobDir: string): Record<string, string> {
  const files: Record<string, string> = {};
  if (!fs.existsSync(jobDir)) return files;
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!prefix && EXCLUDED_TOP.has(entry.name)) continue;
      if (!prefix && (entry.name === 'job.json' || entry.name === CHAT_NOTES || entry.name.startsWith('.lock') || entry.name.endsWith('.tmp'))) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        files[rel] = `symlink:${fs.readlinkSync(abs)}`;
      } else if (entry.isDirectory()) {
        if (!EXPORTS.has(rel)) walk(abs, rel);
      } else if (entry.isFile()) {
        files[rel] = sha256File(abs);
      }
    }
  };
  walk(jobDir, '');
  return files;
}

interface SnapshotDiff {
  added: string[];
  removed: string[];
  modified: string[];
  changed: string[];
}

export function diffSnapshots(before: Record<string, string>, after: Record<string, string>): SnapshotDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const key of Object.keys(after)) {
    if (!(key in before)) added.push(key);
    else if (before[key] !== after[key]) modified.push(key);
  }
  for (const key of Object.keys(before)) {
    if (!(key in after)) removed.push(key);
  }
  added.sort();
  removed.sort();
  modified.sort();
  return { added, removed, modified, changed: [...added, ...removed, ...modified].sort() };
}

function escapeRegex(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/** Glob-ish matcher: exact paths, `*` within a segment, and `/**` for subtrees. */
function matchScope(rel: string, pattern: string): boolean {
  const norm = rel.replace(/\\/g, '/');
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return norm === prefix || norm.startsWith(prefix + '/');
  }
  const re = new RegExp(
    '^' +
      pattern
        .split('**')
        .map((part) => part.split('*').map(escapeRegex).join('[^/]*'))
        .join('.*') +
      '$',
  );
  return re.test(norm);
}

/** A pattern that starts with "!" takes files out again, like the last rule of an agent's own permissions. */
export function outsideScope(changed: string[], allowed: string[]): string[] {
  const not = allowed.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  return changed.filter((rel) => !allowed.some((pattern) => matchScope(rel, pattern)) || not.some((pattern) => matchScope(rel, pattern)));
}
