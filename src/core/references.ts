import fs from 'node:fs';
import path from 'node:path';
import { REFERENCES_REL } from './config.js';
import { isPicture } from './contracts.js';
import type { Job } from './types.js';

const BRIEF = /(^|\/)brief\.md$/i;

/**
 * The files of docs/references that one job reads, relative to that folder. A folder with a brief.md belongs to the jobs
 * of that brief (`own`). Everything else is shared. The brief itself is left out, because the agents get it as the request.
 */
export function jobReferences(files: string[], own?: string): string[] {
  const ideas = files.filter((f) => BRIEF.test(f) && f.includes('/')).map((f) => path.posix.dirname(f));
  const ownerOf = (file: string): string | undefined =>
    ideas.filter((folder) => file.startsWith(`${folder}/`)).sort((a, b) => a.length - b.length).at(-1);
  return files.filter((file) => {
    const owner = ownerOf(file);
    return !BRIEF.test(file) && (owner === undefined || owner === own);
  });
}

/** The folder of a brief inside docs/references, for example "landing-page". undefined = the brief is somewhere else. */
export function folderOfBrief(repoRoot: string, briefFile: string): string | undefined {
  const root = path.join(repoRoot, REFERENCES_REL);
  if (!fs.existsSync(root)) return undefined;
  // Real paths, because Windows has short names and ignores upper and lower case.
  const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(briefFile)).replaceAll('\\', '/');
  if (rel.startsWith('../') || path.isAbsolute(rel) || !rel.includes('/')) return undefined;
  if (!BRIEF.test(rel)) throw new Error(`Name the brief "brief.md" when it is in a folder of ${REFERENCES_REL}. The name tells other jobs that the pictures beside it are not for them.`);
  return path.posix.dirname(rel);
}

/** In the job folder: what ds-factory saved from the Motif board of the job. */
export const BOARD_DIR = 'motif';
export const BOARD_TEXT = 'board.md';

interface BoardFiles {
  text: string;
  pictures: string[];
  styles: string[];
  /** Names of the references, such as "hero-1" for hero-1.jpg, hero-1.2.jpg and hero-1.own1.jpg. */
  references: string[];
}

/** undefined = the brief names no board, and then nothing of Motif is used. */
export function boardFiles(jobDir: string, job: Pick<Job, 'motif'>): BoardFiles | undefined {
  if (!job.motif) return undefined;
  const dir = path.join(jobDir, BOARD_DIR);
  const files = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const pictures = files.filter(isPicture);
  return {
    text: path.join(dir, BOARD_TEXT),
    pictures: pictures.map((f) => path.join(dir, f)),
    styles: files.filter((f) => /^style-.*\.md$/.test(f)).map((f) => path.join(dir, f)),
    references: [...new Set(pictures.map((f) => f.split('.')[0]))],
  };
}
