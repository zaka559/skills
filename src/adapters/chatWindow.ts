import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../core/types.js';
import { agentEnv, quoteWinArg } from './process.js';

const quoteSh = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

/** What the new chat reads first. A relative path, because job folders never contain characters a shell could misread. */
function firstMessage(cwd: string, instructionFile: string): string {
  return `Read ${path.relative(cwd, instructionFile).replace(/\\/g, '/')} and follow it exactly.`;
}

/** The harness as an interactive chat: the person sees every step and answers its permission questions. */
function chatArgs(req: AgentRequest, message: string): string[] {
  return req.harness.toLowerCase().includes('claude') ? [...req.extraArgs, message] : [...req.extraArgs, '--prompt', message];
}

/** `customCommand` is `session.command` from the config, with its placeholders already filled in. */
function chatScript(req: AgentRequest, instructionFile: string, customCommand: string | undefined, platform: NodeJS.Platform): string {
  const args = chatArgs(req, req.firstMessage ?? firstMessage(req.cwd, instructionFile));
  if (platform === 'win32') {
    // "call" returns here even when the harness is a .cmd file, but it reads percent signs twice.
    const line = customCommand ?? [req.command, ...args.map((a) => quoteWinArg(a).replace(/%/g, '%%%%'))].join(' ');
    return ['@echo off', 'chcp 65001 >nul', `title ds-factory ${req.role}`, `call ${line}`, 'if errorlevel 1 pause', 'exit', ''].join('\r\n');
  }
  const line = customCommand ?? [req.command, ...args.map(quoteSh)].join(' ');
  return ['#!/bin/sh', `cd ${quoteSh(req.cwd)} || exit 1`, 'export DS_FACTORY_AGENT=1', 'unset CLAUDECODE', line, ''].join('\n');
}

function canOpenWindow(platform: NodeJS.Platform): boolean {
  if (process.env.CI || process.env.SSH_CONNECTION) return false;
  return platform === 'win32' || platform === 'darwin' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/** Opens a terminal window with a fresh chat. False when that is not possible here. */
export async function openChatWindow(req: AgentRequest, instructionFile: string, customCommand?: string): Promise<boolean> {
  const { platform } = process;
  if (!canOpenWindow(platform)) return false;
  const extension = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'command' : 'sh';
  const file = path.join(req.logDir, `chat-${req.role}-${Date.now()}.${extension}`);
  fs.writeFileSync(file, chatScript(req, instructionFile, customCommand, platform), { encoding: 'utf8', mode: 0o755 });

  // Claude Code refuses to start inside another Claude Code chat, which may be where "ds-factory run" was started.
  const options = { cwd: req.cwd, env: agentEnv(req.cwd, { CLAUDECODE: undefined }), stdio: 'ignore' as const };
  const child =
    platform === 'win32'
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "ds-factory" "${path.relative(req.cwd, file)}""`], { ...options, windowsVerbatimArguments: true })
      : platform === 'darwin'
        ? spawn('open', [file], options)
        : spawn('x-terminal-emulator', ['-e', file], { ...options, detached: true });
  return new Promise((resolve) => {
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}
