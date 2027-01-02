import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest, AgentResult } from '../core/types.js';
import { AgentProcessError, AgentTimeoutError } from './types.js';
import { spawnCommand } from './process.js';
import { ensureDir } from '../core/fs.js';

function parseClaudeOutput(stdout: string): AgentResult {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: '' };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj.is_error === true) {
      throw new AgentProcessError(`Claude Code reported error: ${String(obj.result ?? obj.error ?? 'unknown')}`);
    }
    const result: AgentResult = {
      text: typeof obj.result === 'string' ? obj.result : trimmed,
    };
    const sessionId = obj.session_id ?? obj.sessionId;
    if (typeof sessionId === 'string' && sessionId) result.sessionId = sessionId;
    const usage = obj.usage as Record<string, unknown> | undefined;
    const tokens =
      typeof usage?.total_tokens === 'number'
        ? (usage.total_tokens as number)
        : typeof usage?.input_tokens === 'number' || typeof usage?.output_tokens === 'number'
          ? [usage?.input_tokens, usage?.output_tokens, usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens].reduce<number>((sum, n) => sum + Number(n ?? 0), 0)
          : undefined;
    const cost = typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined;
    if (tokens !== undefined || cost !== undefined) {
      result.usage = { ...(tokens !== undefined ? { tokens } : {}), ...(cost !== undefined ? { costUsd: cost } : {}) };
    }
    return result;
  } catch (err) {
    if (err instanceof AgentProcessError) throw err;
    return { text: trimmed };
  }
}

export async function runClaude(req: AgentRequest): Promise<AgentResult> {
  ensureDir(req.logDir);
  const args = [
    '-p',
    '--output-format',
    'json',
    '--model',
    req.modelId,
    ...(req.sessionId ? ['--resume', req.sessionId] : []),
    ...req.extraArgs,
  ];
  const res = await spawnCommand(req.command, args, {
    cwd: req.cwd,
    input: req.prompt,
    timeoutMs: req.timeoutMs,
    shell: process.platform === 'win32',
  });
  fs.writeFileSync(path.join(req.logDir, `claude-${req.role}-${Date.now()}.log`), `${res.stdout}\n--- stderr ---\n${res.stderr}\n`, 'utf8');
  if (res.timedOut) {
    throw new AgentTimeoutError(`Claude Code timed out after ${req.timeoutMs}ms`, res.stdout, res.stderr);
  }
  if (res.code !== 0) {
    throw new AgentProcessError(
      `Claude Code exited with code ${res.code}: ${(res.stderr || res.stdout).slice(-1500)}`,
      res.stdout,
      res.stderr,
      res.code,
    );
  }
  return parseClaudeOutput(res.stdout);
}
