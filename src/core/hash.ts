import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Hash a text file with normalized line endings (LF). Used for vendored skill pins so Windows CRLF checkouts don't break verification. */
export function sha256TextFileNormalized(file: string): string {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return sha256Text(text);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function hashFileMap(files: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(files).sort()) sorted[key] = files[key];
  return sha256Text(canonicalJson({ files: sorted }));
}

export function listFilesRecursive(dir: string, prefix = ''): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(abs, rel));
    else if (entry.isFile()) out.push(rel);
    else if (entry.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed in design artifacts: ${rel}`);
    }
  }
  return out.sort();
}

/** ds-factory writes these beside the design, also after an approval. ".check" has pictures that ds-designer makes again. */
const NOT_DESIGN = /^(approval\.json|(feedback|critique)-\d+\.md|\.check\/.*)$/;

/**
 * Hash of what a person approves in a design task. Pages of ds-designer are the design itself, so there every file counts.
 * For the other tools it is notes.md + previews/**, as in older versions, so that old approvals stay valid.
 */
export function hashTaskDir(taskDir: string): { hash: string; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const all = listFilesRecursive(taskDir);
  if (all.some((rel) => rel.endsWith('.html'))) {
    for (const rel of all) if (!NOT_DESIGN.test(rel)) files[rel] = sha256File(path.join(taskDir, rel));
    return { hash: hashFileMap(files), files };
  }
  const notes = path.join(taskDir, 'notes.md');
  if (fs.existsSync(notes) && fs.statSync(notes).isFile()) {
    files['notes.md'] = sha256File(notes);
  }
  const previewsDir = path.join(taskDir, 'previews');
  for (const rel of listFilesRecursive(previewsDir)) {
    const abs = path.join(previewsDir, rel);
    files[`previews/${rel}`] = sha256File(abs);
  }
  return { hash: hashFileMap(files), files };
}

/** Hash every file under a directory (used for docs/references). */
export function hashDirectory(dir: string): string {
  const files: Record<string, string> = {};
  if (fs.existsSync(dir)) {
    for (const rel of listFilesRecursive(dir)) {
      files[rel] = sha256File(path.join(dir, rel));
    }
  }
  return hashFileMap(files);
}

export function computeDesignHash(planHash: string, taskApprovals: Record<string, string>): string {
  const tasks: Record<string, string> = {};
  for (const key of Object.keys(taskApprovals).sort()) tasks[key] = taskApprovals[key];
  return sha256Text(canonicalJson({ planHash, tasks }));
}
