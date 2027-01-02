import fs from 'node:fs';
import path from 'node:path';
import { DIRECTIONS } from './directions.js';
import { jobDir } from './jobs.js';

/** What the person said to the agents of a job. */
interface Message {
  about: string;
  text: string;
  at: string;
}

/** Remarks from a chat that are no decision. One line for each: "- <time>: <text>". Written by ds-factory, so no agent is blamed for it. */
export const CHAT_NOTES = 'chat-notes.md';

/** Newest first. The files of the decisions start with a summary for the agents, which is left out. */
export function messagesOf(dir: string): Message[] {
  const found: Message[] = [];
  const read = (folder: string, name: string, about: (summary: string) => string): void => {
    const file = path.join(folder, name);
    const [, summary, text] = /^## Summary\n((?:- .*\n)*)\n?([\s\S]*)$/.exec(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')) ?? ['', '', ''];
    found.push({ about: about(summary), text: text.trim() || (/changed the job type.*? to (\w+)/.exec(summary)?.[0] ?? summary.trim()), at: fs.statSync(file).mtime.toISOString() });
  };
  for (const name of fs.readdirSync(dir)) {
    if (/^feedback-\d+\.md$/.test(name)) read(dir, name, (summary) => (/to the plan/.test(summary) ? 'about the plan' : 'to the builder'));
    else if (/^reply-\d+\.md$/.test(name)) read(dir, name, () => 'answered a question');
    else if (/^redesign-\d+\.md$/.test(name)) read(dir, name, () => 'asked to start again');
  }
  const design = path.join(dir, 'design');
  for (const task of fs.existsSync(design) ? fs.readdirSync(design).filter((n) => n === DIRECTIONS || /^T\d+$/.test(n)) : []) {
    for (const name of fs.readdirSync(path.join(design, task)).filter((n) => /^feedback-\d+\.md$/.test(n))) read(path.join(design, task), name, () => (task === DIRECTIONS ? 'about the directions' : `about design ${task.slice(1)}`));
  }
  for (const line of chatNotes(dir).split('\n')) {
    const [, at, text] = /^- (\S+): (.+)$/.exec(line) ?? [];
    if (text) found.push({ about: 'said in the chat', text, at });
  }
  return found.sort((a, b) => b.at.localeCompare(a.at));
}

export function chatNotes(dir: string): string {
  try {
    return fs.readFileSync(path.join(dir, CHAT_NOTES), 'utf8').trim();
  } catch {
    return '';
  }
}

export function addChatNote(repoRoot: string, jobId: string, text: string): void {
  fs.appendFileSync(path.join(jobDir(repoRoot, jobId), CHAT_NOTES), `- ${new Date().toISOString()}: ${text.trim().replace(/\s+/g, ' ')}\n`, 'utf8');
}
