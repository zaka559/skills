import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest, AgentResult, AgentUsage, RunReport } from '../core/types.js';
import type { ChatSize } from './claudeChat.js';
import { AgentLimitError, AgentProcessError, AgentTimeoutError } from './types.js';
import { spawnCommand } from './process.js';
import { exportedPictures, readRun } from './runReport.js';
import { ensureDir } from '../core/fs.js';
import { LOG_END } from '../core/progress.js';

function walkJson(value: unknown, visit: (key: string, val: unknown) => void): void {
  if (Array.isArray(value)) {
    for (const v of value) walkJson(v, visit);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      visit(k, v);
      walkJson(v, visit);
    }
  }
}

function parseOpencodeOutput(stdout: string): AgentResult {
  const parsed: unknown[] = [];
  const trimmed = stdout.trim();
  if (!trimmed) return { text: '' };
  try {
    parsed.push(JSON.parse(trimmed));
  } catch {
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith('{') && !s.startsWith('[')) continue;
      try {
        parsed.push(JSON.parse(s));
      } catch {
        /* ignore non-json line */
      }
    }
  }
  let text = '';
  let sessionId: string | undefined;
  let tokens: number | undefined;
  let costUsd: number | undefined;
  const textParts: string[] = [];
  for (const item of parsed) {
    walkJson(item, (key, val) => {
      if (!sessionId && typeof val === 'string' && ['sessionID', 'sessionId', 'session_id'].includes(key)) {
        sessionId = val;
      }
      if (!costUsd && typeof val === 'number' && ['cost', 'total_cost_usd', 'costUsd'].includes(key)) {
        costUsd = val;
      }
      if (tokens === undefined && typeof val === 'number' && key === 'total_tokens') tokens = val;
      if (typeof val === 'string' && ['text', 'result'].includes(key) && val.trim()) {
        textParts.push(val);
      }
    });
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      if (obj.type === 'error' || (obj.error && typeof obj.error === 'string')) {
        const { error, limited } = readRun(JSON.stringify(obj));
        throw limited ? new AgentLimitError(`OpenCode stopped: ${error}`) : new AgentProcessError(`OpenCode reported error: ${error ?? 'unknown'}`);
      }
    }
  }
  if (textParts.length) text = textParts[textParts.length - 1];
  else if (parsed.length === 1 && parsed[0] && typeof parsed[0] === 'object') {
    const obj = parsed[0] as Record<string, unknown>;
    if (typeof obj.content === 'string') text = obj.content;
    if (!text && typeof obj.message === 'string') text = obj.message;
  }
  if (!text) text = stdout.trim();
  return {
    text,
    ...(sessionId ? { sessionId } : {}),
    ...(tokens !== undefined || costUsd !== undefined
      ? { usage: { ...(tokens !== undefined ? { tokens } : {}), ...(costUsd !== undefined ? { costUsd } : {}) } }
      : {}),
  };
}

export async function runOpencode(req: AgentRequest): Promise<AgentResult> {
  ensureDir(req.logDir);
  const promptFile = path.join(req.logDir, `prompt-${req.role}-${Date.now()}.md`);
  fs.writeFileSync(promptFile, req.prompt, 'utf8');
  const args = [
    'run',
    '--format',
    'json',
    '--auto',
    '--model',
    req.modelId,
    ...(req.sessionId ? ['--session', req.sessionId] : []),
    ...req.extraArgs,
    '--file',
    promptFile,
    'Execute the attached ds-factory role prompt. Follow it exactly.',
  ];
  // Written while the agent works, so that nothing is lost when ds-factory itself is stopped.
  const log = path.join(req.logDir, `opencode-${req.role}${req.taskId ? `-${req.taskId}` : ''}-${Date.now()}.log`);
  fs.writeFileSync(log, '', 'utf8');
  const res = await spawnCommand(req.command, args, {
    cwd: req.cwd,
    timeoutMs: req.timeoutMs,
    shell: process.platform === 'win32',
    onStdout: (chunk) => fs.appendFileSync(log, chunk, 'utf8'),
  });
  fs.appendFileSync(log, `\n${LOG_END}\n${res.stderr}\n`, 'utf8');
  const report = readRun(res.stdout);
  try {
    if (res.timedOut) throw new AgentTimeoutError(`OpenCode timed out after ${req.timeoutMs}ms`, res.stdout, res.stderr);
    if (res.code !== 0 && !report.error) {
      throw new AgentProcessError(`OpenCode exited with code ${res.code}: ${(res.stderr || res.stdout).slice(-1500)}`, res.stdout, res.stderr, res.code);
    }
    const result = parseOpencodeOutput(res.stdout);
    return { ...result, ...(report.steps > 0 ? { usage: { tokens: report.tokens, costUsd: report.costUsd } } : {}), report };
  } catch (err) {
    if (err instanceof AgentProcessError || err instanceof AgentTimeoutError) err.report = report;
    throw err;
  }
}

const ask = (command: string, args: string[], cwd: string) => spawnCommand(command, args, { cwd, timeoutMs: 30_000, shell: process.platform === 'win32' });

/** An answer of the running OpenCode server. */
async function askServer<T>(command: string, cwd: string, operation: string, params: Record<string, string>, body?: object): Promise<T> {
  const args = Object.entries(params).flatMap(([key, value]) => ['--param', `${key}=${value}`]);
  const { stdout } = await ask(command, ['api', operation, ...args, ...(body ? ['--data', JSON.stringify(body)] : [])], cwd);
  return (JSON.parse(stdout.slice(stdout.indexOf('{'))) as { data: T }).data;
}

/** Sends a message to a chat, as if the person had written it. It waits its turn when the chat is busy. */
export async function messageOpencodeChat(command: string, chatId: string, text: string, cwd: string): Promise<boolean> {
  try {
    const { code } = await ask(command, ['api', 'session.prompt', '--param', `sessionID=${chatId}`, '--data', JSON.stringify({ text, delivery: 'queue' })], cwd);
    return code === 0;
  } catch {
    return false; // the person is asked to write in the chat
  }
}

interface ModelRef {
  id: string;
  providerID: string;
}

const chatInfo = (command: string, chatId: string, cwd: string) => askServer<{ agent?: string; model?: ModelRef }>(command, cwd, 'session.get', { sessionID: chatId });

/** A new chat in the same project, with the model and the agent of `chatId`, that starts to work on `text`. */
export async function newOpencodeChat(command: string, chatId: string, title: string, text: string, cwd: string): Promise<boolean> {
  try {
    const { agent, model } = await chatInfo(command, chatId, cwd);
    const { id } = await askServer<{ id: string }>(command, cwd, 'session.create', {}, { title, location: { directory: cwd }, ...(agent ? { agent } : {}), ...(model ? { model } : {}) });
    return await messageOpencodeChat(command, id, text, cwd);
  } catch {
    return false; // the person opens one
  }
}

async function opencodeWindow(command: string, chatId: string, cwd: string): Promise<number | undefined> {
  const { model } = await chatInfo(command, chatId, cwd);
  const models = await askServer<Array<ModelRef & { limit?: { context?: number } }>>(command, cwd, 'model.list', {});
  return models.find((m) => m.id === model?.id && m.providerID === model.providerID)?.limit?.context;
}

/** The tokens that one step sent. */
export async function opencodeChatSize(command: string, chatId: string, cwd: string): Promise<ChatSize | undefined> {
  type Message = { tokens?: { input?: number; cache?: { read?: number; write?: number } } };
  const step = async (order: 'asc' | 'desc'): Promise<number | undefined> => {
    const messages = await askServer<Message[]>(command, cwd, 'session.message.list', { sessionID: chatId, type: 'assistant', limit: '20', order });
    return messages.map((m) => (m.tokens?.input ?? 0) + (m.tokens?.cache?.read ?? 0) + (m.tokens?.cache?.write ?? 0)).find((tokens) => tokens > 0);
  };
  const [start, now, window] = await Promise.all([step('asc'), step('desc'), opencodeWindow(command, chatId, cwd).catch(() => undefined)]);
  return now === undefined ? undefined : { start: start ?? 0, now, ...(window ? { window } : {}) };
}

/** What the helpers of `leadId`, or without it the chats, used that started with the order to read `instructionFile`. undefined = no such chat was found. */
export async function opencodeChatUsage(req: AgentRequest, instructionFile: string, since: number, leadId?: string): Promise<AgentUsage | undefined> {
  type Session = { id: string; cost?: number; tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }; time: { updated: number } };
  const sessions = await askServer<Session[]>(req.command, req.cwd, 'session.list', leadId ? { parentID: leadId } : { limit: '20' });
  let usage: AgentUsage | undefined;
  for (const { id, tokens, cost } of sessions.filter((s) => s.time.updated >= since && s.tokens)) {
    const { stdout } = await ask(req.command, ['session', 'export', id], req.cwd);
    const { messages } = JSON.parse(stdout.slice(stdout.indexOf('{'))) as { messages: Array<{ type?: string }> };
    // Other chats can name the file too, for example the one in which ds-factory was started.
    const order = messages.slice(0, messages.findIndex((m) => m.type === 'assistant'));
    if (!JSON.stringify(order).includes(path.basename(instructionFile))) continue;
    const sum = [tokens?.input, tokens?.output, tokens?.reasoning, tokens?.cache?.read, tokens?.cache?.write].reduce<number>((a, n) => a + (n ?? 0), 0);
    usage = { tokens: (usage?.tokens ?? 0) + sum, costUsd: (usage?.costUsd ?? 0) + (cost ?? 0) };
  }
  return usage;
}

/** Pictures from the helpers of the chat that leads the job. */
async function picturesFromHelpers(req: AgentRequest, since: number, leadId: string): Promise<RunReport | undefined> {
  const helpers = await askServer<Array<{ id: string; time: { updated: number } }>>(req.command, req.cwd, 'session.list', { parentID: leadId });
  const pictures = [];
  for (const helper of helpers.filter((h) => h.time.updated >= since).sort((a, b) => a.time.updated - b.time.updated)) {
    const { stdout } = await ask(req.command, ['session', 'export', helper.id], req.cwd);
    pictures.push(...exportedPictures(JSON.parse(stdout.slice(stdout.indexOf('{')))));
  }
  return pictures.length > 0 ? { steps: 0, tokens: 0, costUsd: 0, texts: [], pictures } : undefined;
}

/** Pictures from the chat of a role. A chat window has no output to read, but OpenCode keeps the chat. */
export async function picturesFromChat(req: AgentRequest, since: number, leadId?: string): Promise<RunReport | undefined> {
  const run = (args: string[]) => ask(req.command, args, req.cwd);
  try {
    const fromHelpers = leadId ? await picturesFromHelpers(req, since, leadId).catch(() => undefined) : undefined;
    if (fromHelpers) return fromHelpers;
    const list = JSON.parse((await run(['session', 'list', '--format', 'json', '-n', '10'])).stdout) as Array<{ id: string; directory: string; updated: number }>;
    const chat = list.filter((s) => s.updated >= since && path.resolve(s.directory) === path.resolve(req.cwd)).sort((a, b) => b.updated - a.updated)[0];
    if (!chat) return undefined;
    const { stdout } = await run(['session', 'export', chat.id]);
    return { steps: 0, tokens: 0, costUsd: 0, texts: [], pictures: exportedPictures(JSON.parse(stdout.slice(stdout.indexOf('{')))) };
  } catch {
    return undefined; // validation says what is missing
  }
}
