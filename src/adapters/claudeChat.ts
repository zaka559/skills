import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Picture } from '../core/types.js';
import { jsonLines } from './runReport.js';

type Json = Record<string, any>;

/** How much of a chat has been used: at its first answer, and now. */
export interface ChatSize {
  start: number;
  now: number;
  /** Tokens that fit into the memory of its model, when that is known. */
  window?: number;
}

/** Claude Code keeps every chat here, one JSON object per line. The chats of helpers are in a folder of their chat. */
const projectsDir = (): string => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');

function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** Chats and helpers that were still written to after `since`. */
function recentChats(since: number): string[] {
  const recent = (file: string): boolean => {
    try {
      return file.endsWith('.jsonl') && fs.statSync(file).mtimeMs >= since;
    } catch {
      return false;
    }
  };
  return list(projectsDir()).flatMap((project) => list(project).flatMap((entry) => (entry.endsWith('.jsonl') ? [entry] : list(path.join(entry, 'subagents'))))).filter(recent);
}

const blocks = (line: Json): Json[] => (Array.isArray(line.message?.content) ? line.message.content : []);

/** Pictures that a chat exported from the design tool after `since`. Only chats that were told to read `instructionFile` count. */
export function claudePictures(instructionFile: string, since: number): Picture[] {
  const found: Array<Picture & { at: number }> = [];
  for (const file of recentChats(since)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(path.basename(instructionFile))) continue;
    const shapes = new Map<string, string>();
    for (const line of jsonLines(text) as Json[]) {
      const at = Date.parse(line.timestamp ?? '');
      if (!(at >= since)) continue;
      for (const block of blocks(line)) {
        if (block.type === 'tool_use' && /export_shape$/.test(String(block.name)) && typeof block.input?.shapeId === 'string') shapes.set(block.id, block.input.shapeId);
        const shape = block.type === 'tool_result' ? shapes.get(block.tool_use_id) : undefined;
        const picture = shape && Array.isArray(block.content) ? block.content.find((c: Json) => c.type === 'image' && typeof c.source?.data === 'string') : undefined;
        if (shape && picture) found.push({ at, shape, data: Buffer.from(picture.source.data, 'base64') });
      }
    }
  }
  return found.sort((a, b) => a.at - b.at).map(({ shape, data }) => ({ shape, data }));
}

/** Tokens of the helpers, or of the chat, that started with the order to read `instructionFile`. undefined = no such chat was found. */
export function claudeChatTokens(instructionFile: string, since: number, helpers: boolean): number | undefined {
  const used = new Map<string, number>();
  for (const file of recentChats(since)) {
    if ((path.basename(path.dirname(file)) === 'subagents') !== helpers) continue;
    const lines = jsonLines(fs.readFileSync(file, 'utf8')) as Json[];
    // Other chats can name the file too, for example the one in which ds-factory was started.
    const order = lines.slice(0, lines.findIndex((l) => l.message?.usage)).filter((l) => l.type === 'user');
    if (!order.some((l) => JSON.stringify(l.message).includes(path.basename(instructionFile)))) continue;
    for (const [i, line] of lines.entries()) {
      const usage = line.message?.usage;
      // One answer has a line for each of its parts, and each line repeats the same numbers.
      if (usage) used.set(`${file} ${line.message.id ?? i}`, (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0));
    }
  }
  return used.size > 0 ? [...used.values()].reduce((a, b) => a + b, 0) : undefined;
}

/** Large enough for some steps with pictures, and small enough to be read before every role. */
const PART_BYTES = 8 * 1024 * 1024;

function readPart(file: string, fromEnd: boolean): string {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, PART_BYTES));
    fs.readSync(fd, buffer, 0, buffer.length, fromEnd ? size - buffer.length : 0);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Claude Code does not say this. From generation 5 on, the models take a million tokens. Anything else counts as the small size, which is safe. */
const claudeWindow = (model = ''): number => (/^claude-[a-z]+-([5-9]|\d\d)(-|$)/.test(model) ? 1_000_000 : 200_000);

/** Tokens that each step of this chat sent, oldest first. Helpers do not count. */
function steps(text: string): Array<{ tokens: number; model?: string }> {
  return (jsonLines(text) as Json[]).flatMap((line) => {
    const usage = line.isSidechain ? undefined : line.message?.usage;
    const tokens = usage ? (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : 0;
    return tokens > 0 ? [{ tokens, model: line.message.model }] : [];
  });
}

export function claudeChatSize(chatId: string): ChatSize | undefined {
  const file = list(projectsDir()).map((project) => path.join(project, `${chatId}.jsonl`)).find((f) => fs.existsSync(f));
  if (!file) return undefined;
  const now = steps(readPart(file, true)).at(-1);
  return now && { now: now.tokens, start: steps(readPart(file, false))[0]?.tokens ?? 0, window: claudeWindow(now.model) };
}
