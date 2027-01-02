// The instructions of every role for one fixed job, to prove that a change for one design tool leaves the others alone.
import fs from 'node:fs';
import path from 'node:path';
import { createTestEnv } from './helpers.js';
import { buildPrompt } from '../src/prompts.js';
import { directionsTask } from '../src/core/directions.js';
import type { Job, PlanPage, PlanTask, Role } from '../src/core/types.js';

const TASKS: PlanTask[] = ['T1', 'T2'].map((id) => ({ id, title: `Screen ${id}`, goal: 'g', deliverable: 'd', tool: 'x', done_when: 'w', app_routes: ['/'] }));
const PLAN = `## Summary\n- plan\n\n## References\n- brand.png: scale\n\n\`\`\`json\n${JSON.stringify({ tasks: TASKS })}\n\`\`\`\n`;

/** One text with all prompts. Paths of this computer are replaced. */
export function promptSnapshot(tool: string, opts: { project?: object; pages?: PlanPage[]; intake?: boolean } = {}): string {
  const tasks = opts.pages ? TASKS.map((t) => ({ ...t, pages: opts.pages })) : TASKS;
  const env = createTestEnv('ds-factory-prompts-');
  try {
    const repoRoot = env.root;
    const jobDir = path.join(repoRoot, 'job');
    const referencesDir = path.join(repoRoot, 'refs');
    const put = (rel: string, text: string): void => {
      fs.mkdirSync(path.dirname(path.join(repoRoot, rel)), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, rel), text);
    };
    put('refs/brand.png', 'x');
    put('job/brief.md', 'A landing page');
    put('job/intake.md', 'ok');
    put('job/plan.md', PLAN);
    put('job/spec.md', 'spec');
    put('job/design/T1/notes.md', 'notes');
    put('job/design/T1/previews/01.png', 'x');
    put('job/design/directions/previews/A.png', 'x');
    const job = {
      id: '0001-x', title: 'X', source: 'local', round: 1, type: 'design', designKind: 'new', planHash: 'p', designHash: 'd', baseSha: 'b', taskIndex: 0, taskApprovals: {},
      config: { project: { root: '.', setup: [], checks: [], ...opts.project }, design: { tool, notes: 'tool notes' } },
    } as unknown as Job;
    const shared = {
      repoRoot, jobDir, referencesDir, worktree: path.join(repoRoot, 'tree'), skills: [], tasks,
      artwork: [{ name: 'hero', shows: 'a lake', size: '1200x800', prompt: 'A lake.' }, { name: 'team', shows: 'the team', size: '800x600', prompt: 'A team.', path: path.join(jobDir, 'artwork', 'team.png') }],
      icons: 'lucide' as const, effect: { where: 'hero', looks: 'light', moves: 'slowly', still: 'calm' }, pictureUrl: 'http://127.0.0.1:1',
    };
    const out: string[] = [];
    const add = (name: string, role: Role, more: object = {}): void => void out.push(`######## ${name}\n${buildPrompt({ ...shared, job, role, ...more })}`);
    if (opts.intake) add('intake', 'intake');
    add('planner', 'planner');
    add('directions', 'designer', { task: directionsTask(TASKS[0]) });
    add('designer', 'designer', { task: TASKS[0] });
    add('designer after a pick', 'designer', { task: TASKS[0], job: { ...job, direction: { id: 'A', name: 'Lake', idea: 'calm' } }, critique: 'uneven gaps' });
    add('designer, second task', 'designer', { task: TASKS[1] });
    add('designer, corrects its file', 'designer', { task: TASKS[0], outputPath: path.join(jobDir, 'design', 'T1', 'notes.md'), refused: 'no summary', fix: true, resumed: true });
    add('critic', 'reviewer-design', { task: TASKS[0], outputPath: path.join(jobDir, 'design', 'T1', 'critique-1.md') });
    add('spec-writer', 'spec-writer');
    add('builder', 'builder');
    add('reviewer-code', 'reviewer-code');
    add('reviewer-design', 'reviewer-design');
    add('approver', 'approver');
    return `${out.join('\n').replaceAll(repoRoot, '<root>').replaceAll('\\', '/')}\n`;
  } finally {
    env.cleanup();
  }
}
