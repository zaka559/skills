import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';

interface ProcessOptions {
  cwd: string;
  input?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  shell?: boolean;
  /** Called with the output while the command runs. */
  onStdout?: (chunk: string) => void;
}

interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Options of the `npx` that started ds-factory. npm hands them on to everything below it, where they stop other npm
 * commands: with `allow_scripts`, which can also come from the person's .npmrc, npm refuses every install in a project.
 * All other npm_config_ variables stay, because the person may have set them, for example a registry.
 */
const NPX_OPTIONS = /^npm_config_(allow_scripts|call|package)$/i;

/**
 * Environment for agent CLIs and for project commands (which run agent-written code).
 * The CLI refuses human decisions when DS_FACTORY_AGENT is set.
 * PWD must name `cwd`: a shell such as Git Bash sets it to its own folder, and OpenCode trusts it more than the real one,
 * so agents worked in the main checkout instead of the worktree.
 */
export function agentEnv(cwd: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !NPX_OPTIONS.test(name)));
  return { ...own, ...extra, PWD: cwd, DS_FACTORY_AGENT: '1' };
}

export function quoteWinArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  // Standard Windows argv quoting (backslashes before a quote are doubled).
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    if (backslashes > 0) {
      out += '\\'.repeat(backslashes);
      backslashes = 0;
    }
    out += ch;
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}

/**
 * Spawn a Windows shell command line through cmd.exe without Node re-quoting it.
 * Never detached: a detached cmd.exe on Windows loses the child's stdout pipe.
 * killTree still terminates the whole tree via taskkill /T.
 */
function spawnWindowsShell(line: string, opts: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  const comspec = process.env.ComSpec || 'cmd.exe';
  return spawn(comspec, ['/d', '/s', '/c', `"${line}"`], {
    cwd: opts.cwd,
    env: opts.env,
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
}

export const killTree = (child: ChildProcess): void => {
  if (child.pid) killPid(child.pid, child);
};

/** Ends a process and everything that it started. */
export function killPid(pid: number, child?: ChildProcess): void {
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      try {
        child?.kill();
      } catch {
        /* ignore */
      }
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
}

/** Starts a command that runs until its stdin is closed. The caller reads its output and ends it. */
export function openCommand(command: string, args: string[], cwd: string): ChildProcess {
  const env = agentEnv(cwd);
  if (process.platform === 'win32') return spawnWindowsShell([command, ...args.map(quoteWinArg)].join(' '), { cwd, env });
  return spawn(command, args, { cwd, env, detached: true });
}

const KILL_GRACE_MS = 2000;

export function spawnCommand(command: string, args: string[], opts: ProcessOptions): Promise<ProcessResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const useShell = Boolean(opts.shell);
    const env = agentEnv(opts.cwd, opts.env);
    let child: ChildProcess;
    try {
      if (process.platform === 'win32' && useShell) {
        // `command` may be a command line prefix (for example "node C:/path/fake.mjs").
        const line = [command, ...args.map(quoteWinArg)].join(' ');
        child = spawnWindowsShell(line, { cwd: opts.cwd, env });
      } else if (useShell) {
        const line = [command, ...args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`)].join(' ');
        child = spawn(line, { cwd: opts.cwd, env, shell: '/bin/sh', windowsHide: true, detached: true });
      } else {
        child = spawn(command, args, {
          cwd: opts.cwd,
          env,
          windowsHide: true,
          ...(process.platform !== 'win32' ? { detached: true } : {}),
        });
      }
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) {
        reject(err);
        return;
      }
      resolve({ stdout, stderr, code, signal, timedOut, durationMs: Date.now() - started });
    };

    child.stdout?.on('data', (d: Buffer | string) => {
      const chunk = d.toString();
      stdout += chunk;
      opts.onStdout?.(chunk);
    });
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr += d.toString();
    });
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal));

    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    } else {
      child.stdin?.end();
    }

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        // "close" never comes when a background process still holds the output of a command that has ended.
        timer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          finish(child.exitCode, child.signalCode);
        }, KILL_GRACE_MS);
      }, opts.timeoutMs);
    }
  });
}

/** Run a shell command line (checks, dev server commands, git-like shell strings). */
export function runShellLine(
  commandLine: string,
  cwd: string,
  opts: { timeoutMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<ProcessResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const env = agentEnv(cwd, opts.env);
    let child: ChildProcess;
    try {
      child =
        process.platform === 'win32'
          ? spawn(commandLine, { cwd, env, shell: true, windowsHide: true })
          : spawn(commandLine, { cwd, env, shell: '/bin/sh', windowsHide: true, detached: true });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve({ stdout, stderr, code, signal, timedOut, durationMs: Date.now() - started });
    };
    child.stdout?.on('data', (d: Buffer | string) => (stdout += d.toString()));
    child.stderr?.on('data', (d: Buffer | string) => (stderr += d.toString()));
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal));
    // A helper that the command started, such as the compiler server of .NET, can hold the output open for minutes.
    child.on('exit', (code, signal) => {
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, signal);
      }, KILL_GRACE_MS).unref();
    });
    child.stdin?.end();
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, opts.timeoutMs);
    }
  });
}

export function commandExists(command: string): boolean {
  const first = command.trim().split(/\s+/)[0]?.replace(/^"|"$/g, '') ?? '';
  if (!first) return false;
  if (first.includes('/') || first.includes('\\')) return fs.existsSync(first);
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(finder, [first], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  return res.status === 0 && Boolean((res.stdout ?? '').trim());
}
