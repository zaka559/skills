// An in-process agent for tests: no harness is started, and a test can replace what one role does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commitAll, createFixtureRepo, createTestEnv, SAMPLE_BRIEF, writeOutsideFile, type TestEnv } from './helpers.js';
import { createBriefJob } from '../src/commands/brief.js';
import { approveJob } from '../src/commands/actions.js';
import { runFactory } from '../src/core/engine.js';
import { loadJob } from '../src/core/jobs.js';
import type { AgentRequest, AgentResult, Job, PlanTask, Role } from '../src/core/types.js';

export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
export const TASK: PlanTask = {
  id: 'T1',
  title: 'Home page',
  goal: 'Design it',
  deliverable: 'Previews',
  tool: 'pen.dev',
  done_when: 'Preview exists',
  app_routes: ['/'],
};
export const NOTES = '## Summary\n- designed\n\nSource: https://pen.dev/x\nReferences used: none\n';

/** Intake that suggests a job type. */
export const suggests = (type: unknown, reason = 'because') => (req: AgentRequest): void =>
  write(req.outputPath!, `## Summary\n- ok\n\n\`\`\`json\n${JSON.stringify({ decision: 'ACCEPT', risk: 'low', surfaces: ['ui'], scope: 's', design_kind: 'extend', type, type_reason: reason })}\n\`\`\`\n`);

export type Script = Partial<Record<Role, (req: AgentRequest, normal: () => void) => void>>;

export function write(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** In-process agent: does the normal work for each role unless the script overrides it. */
export function agent(script: Script = {}, calls: AgentRequest[] = []): (req: AgentRequest) => Promise<AgentResult> {
  return async (req) => {
    calls.push(req);
    const out = req.outputPath!;
    const normal = (): void => {
      switch (req.role) {
        case 'intake':
          return write(out, '## Summary\n- ok\n\n```json\n{"decision":"ACCEPT","risk":"low","surfaces":["ui"],"scope":"s","design_kind":"extend"}\n```\n');
        case 'planner':
          return write(out, `## Summary\n- plan\n\n\`\`\`json\n${JSON.stringify({ tasks: [TASK] })}\n\`\`\`\n`);
        case 'designer':
          write(path.join(path.dirname(out), 'previews', '01.png'), PNG);
          return write(out, NOTES);
        case 'spec-writer':
          return write(out, `## Summary\n- spec\n\n${req.prompt.match(/The spec MUST contain the exact line `((?:Design|Plan) hash: [0-9a-f]{64})`/)![1]}\n`);
        case 'builder':
          write(path.join(req.cwd, 'src', 'app.txt'), `built ${calls.length}\n`);
          commitAll(req.cwd, 'feat: build');
          return write(out, '## Summary\n- built\n');
        case 'approver':
          return write(out, '## Summary\n- ready\n\nDECISION: APPROVE\n');
        default:
          return write(out, '## Summary\n- fine\n\nVERDICT: PASS\n');
      }
    };
    const custom = script[req.role];
    if (custom) custom(req, normal);
    else normal();
    return { text: 'done' };
  };
}

export async function withRepo(fn: (repo: string, env: TestEnv) => Promise<void>, opts: Parameters<typeof createFixtureRepo>[1] = {}): Promise<void> {
  const env = createTestEnv('ds-factory-loop-');
  try {
    await env.run(async () => fn(createFixtureRepo(env, { checks: [], ...opts }), env));
  } finally {
    env.cleanup();
  }
}

export async function drive(repo: string, id: string, runAgent = agent()): Promise<Job> {
  await runFactory(repo, { jobQuery: id, deps: { runAgent, checkNarrow: async () => [] } });
  return loadJob(repo, id);
}

export function brief(repo: string, env: TestEnv): string {
  return createBriefJob(repo, writeOutsideFile(env, 'brief.md', SAMPLE_BRIEF)).id;
}

/** Plan and design approved by the human; the job is queued at "spec". */
export async function toSpec(repo: string, id: string, runAgent = agent()): Promise<void> {
  await drive(repo, id, runAgent);
  await approveJob(repo, id);
  await drive(repo, id, runAgent);
  await approveJob(repo, id);
  assert.equal(loadJob(repo, id).stage, 'spec');
}

export const roles = (calls: AgentRequest[]): Role[] => calls.map((c) => c.role);
