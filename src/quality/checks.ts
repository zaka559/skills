import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { agentEnv, runShellLine, killTree } from '../adapters/process.js';

export interface CommandResult {
  command: string;
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  ok: boolean;
}

/** The lines that say why a command failed, short enough for one line of text. */
export function failureLine({ stdout, stderr }: Pick<CommandResult, 'stdout' | 'stderr'>): string {
  const lines = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) => /\berror\b|\bfail(ed|ure)?\b|not found|not recognized/i.test(l) && !/complete log of this run/.test(l));
  return (telling.length > 0 ? telling.slice(0, 2) : lines.slice(-1)).join('; ').slice(0, 240);
}

/** npm names its own problem. These come from the settings, the network, the login, the disk or file rights of this computer. */
const NPM_CANNOT = /^npm (?:error|ERR!) code (EALLOWSCRIPTS|E401|ENEEDAUTH|EACCES|EPERM|EBUSY|ENOSPC|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_SOCKET_TIMEOUT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)\s*$/m;
/** The same from other package managers, so only in setup commands: a test of the app may print such a word too. */
const NO_NETWORK = /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENOSPC)\b/;

/**
 * True when a command failed because of this computer and not because of the code, so that no builder can correct it.
 * Everything that is not certain stays with the builder: a wrong package name, for example, also makes an install fail.
 */
export function cannotRunHere(result: CommandResult, setup: boolean): boolean {
  if (result.ok || result.timedOut) return false;
  const out = `${result.stderr}\n${result.stdout}`;
  const program = /^[\w.-]+(?=\s|$)/.exec(result.command.trim())?.[0].replace(/[.-]/g, '\\$&');
  const missing = program !== undefined && new RegExp(`'${program}' is not recognized|(^|\\s)${program}: (command )?not found|: ${program}: not found`, 'm').test(out);
  return missing || NPM_CANNOT.test(out) || (setup && NO_NETWORK.test(out));
}

export async function runCommandList(
  worktree: string,
  commands: string[],
  timeoutMs = 300_000,
): Promise<{ ok: boolean; results: CommandResult[] }> {
  const results: CommandResult[] = [];
  let ok = true;
  for (const command of commands) {
    const res = await runShellLine(command, worktree, { timeoutMs });
    const passed = !res.timedOut && res.code === 0;
    results.push({
      command,
      code: res.code,
      timedOut: res.timedOut,
      stdout: res.stdout,
      stderr: res.stderr,
      ok: passed,
    });
    if (!passed) {
      ok = false;
      break;
    }
  }
  return { ok, results };
}

interface DevServerHandle {
  url: string;
  child: ChildProcess;
  logs: () => string;
  stop: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function urlReady(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(url, { signal: controller.signal });
      return res.status < 500;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

export async function startDevServer(
  worktree: string,
  rawCommand: string,
  rawUrl: string,
  port: number,
  readyTimeoutMs = 30_000,
): Promise<DevServerHandle> {
  const command = rawCommand.split('{port}').join(String(port));
  // Vite listens only on localhost, which can be ::1, and Next.js reports errors at 127.0.0.1. localhost reaches both.
  const url = rawUrl.split('{port}').join(String(port)).replace('//127.0.0.1', '//localhost');
  let output = '';
  const child =
    process.platform === 'win32'
      ? spawn(command, { cwd: worktree, env: agentEnv(worktree), shell: true, windowsHide: true })
      : spawn(command, { cwd: worktree, env: agentEnv(worktree), shell: '/bin/sh', windowsHide: true, detached: true });
  child.stdout?.on('data', (d: Buffer | string) => {
    output += d.toString();
  });
  child.stderr?.on('data', (d: Buffer | string) => {
    output += d.toString();
  });
  child.on('error', (err) => {
    output += `\n[spawn error] ${err.message}`;
  });

  const stop = async (): Promise<void> => {
    killTree(child);
    await sleep(50);
  };

  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await stop();
      throw new Error(`Dev server exited before becoming ready (code ${child.exitCode}).\n${output.slice(-2000)}`);
    }
    if (await urlReady(url)) {
      return { url, child, logs: () => output, stop };
    }
    await sleep(150);
  }
  await stop();
  throw new Error(`Dev server not ready at ${url} within ${readyTimeoutMs}ms.\n${output.slice(-2000)}`);
}
