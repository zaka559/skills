// Only the builder may put code into a job. These tests let other roles try.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agent, brief, drive, PNG, roles, TASK, toSpec, withRepo, write } from './agent.js';
import { commitAll, createFixtureRepo, createTestEnv, gitOk } from './helpers.js';
import { approveJob, requestChanges, retryJob } from '../src/commands/actions.js';
import { planCodeLines } from '../src/core/contracts.js';
import { runFactory } from '../src/core/engine.js';
import { restoreWorktree, sameTree, treeState } from '../src/core/git.js';
import { jobDir, loadJob } from '../src/core/jobs.js';
import { lockRole, removeLeftoverLocks } from '../src/core/roleLock.js';
import type { AgentRequest, Role } from '../src/core/types.js';

const CODE = 'export const Landing = () => null;\n';
const strayPatches = (repo: string, id: string): string[] => {
  const dir = path.join(jobDir(repo, id), 'logs');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^stray-.*\.patch$/.test(f)).map((f) => path.join(dir, f)) : [];
};
const ofRole = (calls: AgentRequest[], role: Role): AgentRequest[] => calls.filter((c) => c.role === role);

test('worktree: a planner that writes code once is cleaned up, told why, and plans again', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const job = await drive(repo, id, agent({
      planner: (req, normal) => {
        normal();
        if (ofRole(calls, 'planner').length === 1) write(path.join(req.cwd, 'src', 'Landing.tsx'), CODE);
      },
    }, calls));
    assert.equal(job.stage, 'plan-review');
    assert.deepEqual(roles(calls), ['intake', 'planner', 'planner']);
    assert.equal(fs.existsSync(path.join(repo, job.worktree, 'src', 'Landing.tsx')), false);
    const patches = strayPatches(repo, id);
    assert.equal(patches.length, 1);
    assert.match(path.basename(patches[0]), /^stray-planner-/);
    assert.match(fs.readFileSync(patches[0], 'utf8'), /export const Landing/);
    const [first, second] = ofRole(calls, 'planner');
    assert.doesNotMatch(first.prompt, /worktree-modified/);
    assert.match(second.prompt, /worktree-modified/);
  });
});

test('worktree: a planner that writes code twice stops the job, and retry starts clean', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const stopped = await drive(repo, id, agent({ planner: (req, normal) => { normal(); write(path.join(req.cwd, 'Landing.tsx'), CODE); } }, calls));
    const stray = path.join(repo, stopped.worktree, 'Landing.tsx');
    assert.deepEqual([stopped.stage, stopped.reason, stopped.resumeStage], ['needs-human', 'agent-violation', 'plan']);
    assert.match(stopped.error ?? '', /worktree-modified/);
    assert.deepEqual(roles(calls), ['intake', 'planner', 'planner']);
    assert.equal(fs.existsSync(stray), false);
    assert.equal(strayPatches(repo, id).length, 2);
    await retryJob(repo, id);
    assert.equal((await drive(repo, id)).stage, 'plan-review');
    assert.equal(fs.existsSync(stray), false);
  });
});

test('worktree: code that a planner commits is taken back too', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    let n = 0;
    const job = await drive(repo, id, agent({
      planner: (req, normal) => {
        normal();
        if (n++ > 0) return;
        write(path.join(req.cwd, 'Landing.tsx'), CODE);
        commitAll(req.cwd, 'feat: landing');
      },
    }));
    assert.equal(job.stage, 'plan-review');
    assert.equal(gitOk(path.join(repo, job.worktree), ['rev-parse', 'HEAD']), job.baseSha);
    assert.match(fs.readFileSync(strayPatches(repo, id)[0], 'utf8'), /export const Landing/);
  });
});

test('worktree: code left behind by a killed run is removed before the planner starts', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await drive(repo, id, agent({ planner: () => { throw new Error('harness down'); } }));
    const stray = path.join(repo, loadJob(repo, id).worktree, 'Landing.tsx');
    write(stray, CODE);
    await retryJob(repo, id);
    const seen: boolean[] = [];
    const job = await drive(repo, id, agent({ planner: (_r, normal) => { seen.push(fs.existsSync(stray)); normal(); } }));
    assert.equal(job.stage, 'plan-review');
    assert.deepEqual(seen, [false]);
    assert.equal(strayPatches(repo, id).length, 1);
  });
});

test('worktree: when it cannot be restored, the job stops and nothing is thrown away', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const job = await drive(repo, id, agent({
      planner: (req, normal) => {
        normal();
        gitOk(req.cwd, ['switch', '-c', 'elsewhere']);
        write(path.join(req.cwd, 'Landing.tsx'), CODE);
      },
    }, calls));
    assert.deepEqual([job.stage, job.reason], ['needs-human', 'agent-violation']);
    assert.match(job.error ?? '', /elsewhere/);
    assert.equal(ofRole(calls, 'planner').length, 1);
    assert.ok(fs.existsSync(path.join(repo, job.worktree, 'Landing.tsx')));
    // Retry must not accept the code either.
    await retryJob(repo, id);
    assert.equal((await drive(repo, id)).stage, 'needs-human');
  });
});

test('worktree: both reviews are repeated when a reviewer changed code', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await toSpec(repo, id);
    const calls: AgentRequest[] = [];
    const job = await drive(repo, id, agent({
      'reviewer-code': (req, normal) => {
        normal();
        if (ofRole(calls, 'reviewer-code').length === 1) fs.appendFileSync(path.join(req.cwd, 'src', 'app.txt'), 'fixed by reviewer\n');
      },
    }, calls));
    assert.equal(job.stage, 'done', job.error);
    assert.deepEqual([ofRole(calls, 'reviewer-code').length, ofRole(calls, 'reviewer-design').length], [2, 2]);
    assert.doesNotMatch(fs.readFileSync(path.join(repo, 'src', 'app.txt'), 'utf8'), /fixed by reviewer/);
  });
});

test('main folder: code written there stops the job, is named, and is never deleted', async () => {
  for (const role of ['planner', 'builder'] as const) {
    await withRepo(async (repo, env) => {
      const id = brief(repo, env);
      if (role === 'builder') await toSpec(repo, id);
      const calls: AgentRequest[] = [];
      const job = await drive(repo, id, agent({ [role]: (_r: AgentRequest, normal: () => void) => { normal(); write(path.join(repo, 'src', 'Landing.tsx'), CODE); } }, calls));
      assert.deepEqual([job.stage, job.reason], ['needs-human', 'agent-violation'], role);
      assert.match(job.error ?? '', /^main-modified: .*src\/Landing\.tsx/);
      assert.match(job.error ?? '', /own edits/);
      assert.equal(ofRole(calls, role).length, 1);
      assert.equal(fs.readFileSync(path.join(repo, 'src', 'Landing.tsx'), 'utf8'), CODE);
    });
  }
});

test('main folder: a second edit to a changed file, and thrown away edits, are noticed', async () => {
  for (const change of ['edit', 'discard']) {
    await withRepo(async (repo, env) => {
      const id = brief(repo, env);
      const readme = path.join(repo, 'README.md');
      fs.writeFileSync(readme, '# My unsaved work\n');
      const job = await drive(repo, id, agent({
        planner: (_r, normal) => {
          normal();
          if (change === 'edit') fs.appendFileSync(readme, 'agent text\n');
          else gitOk(repo, ['checkout', '--', 'README.md']);
        },
      }));
      assert.match(job.error ?? '', /^main-modified: .*README\.md/, change);
    });
  }
});

test('main folder: a commit by the person during a run does not stop the job', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    fs.writeFileSync(path.join(repo, 'README.md'), '# My work\n');
    const logs: string[] = [];
    await runFactory(repo, {
      jobQuery: id,
      deps: { runAgent: agent({ planner: (_r, normal) => { normal(); commitAll(repo, 'docs: my work'); } }) },
      log: (line) => logs.push(line),
    });
    assert.equal(loadJob(repo, id).stage, 'plan-review');
    assert.ok(logs.some((l) => /main project folder.*planner/i.test(l)), logs.join('\n'));
  });
});

test('git: a second edit is a different state; the main checkout is never restored', async () => {
  const env = createTestEnv('ds-factory-roles-');
  try {
    await env.run(() => {
      const repo = createFixtureRepo(env);
      const file = path.join(repo, 'ünï code.txt');
      write(file, 'one\n');
      const before = treeState(repo);
      assert.ok(sameTree(before, treeState(repo)));
      write(file, 'two\n');
      assert.equal(sameTree(before, treeState(repo)), false);
      assert.throws(() => restoreWorktree(repo, before, path.join(env.root, 'x.patch')), /main checkout/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'two\n');
      assert.throws(() => treeState(path.join(repo, 'does-not-exist')));
    });
  } finally {
    env.cleanup();
  }
});

const fence = (lang: string, lines: number): string => `\`\`\`${lang}\n${'x = 1\n'.repeat(lines)}\`\`\`\n`;

test('plan: only fenced code counts, not the task list, text or diagrams', () => {
  assert.equal(planCodeLines(fence('tsx', 10) + 'text\n' + fence('', 6)), 16);
  assert.equal(planCodeLines(fence('json', 90) + fence('text', 90) + fence('mermaid', 90)), 0);
  assert.equal(planCodeLines('~~~css\na\nb\n~~~\n'), 2);
  assert.equal(planCodeLines('````md\n```\na\n```\n````\n'), 3);
  assert.equal(planCodeLines('- item\n\n  ```ts\n  a\n  ```\n'), 1);
  assert.equal(planCodeLines('```tsx\nnever closed\n'), 1);
});

test('plan: a plan that contains the code is refused once, then planned again', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const job = await drive(repo, id, agent({
      planner: (req, normal) => {
        normal();
        fs.appendFileSync(req.outputPath!, ofRole(calls, 'planner').length === 1 ? fence('tsx', 16) : fence('tsx', 15));
      },
    }, calls));
    assert.equal(job.stage, 'plan-review');
    const planners = ofRole(calls, 'planner');
    assert.equal(planners.length, 2);
    assert.match(planners[1].prompt, /16 lines of code/);
  });
});

test('designer: an editable .pen file in the task folder is part of the design', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    await drive(repo, id);
    await approveJob(repo, id);
    const job = await drive(repo, id, agent({ designer: (req, normal) => { write(path.join(path.dirname(req.outputPath!), 'home.pen'), PNG); normal(); } }));
    assert.equal(job.stage, 'design-review', job.error);
    assert.equal(TASK.id, 'T1');
  });
});

// --- Edit rules given to the harness -----------------------------------------

const RULE_DIR = path.join('.opencode', 'agents');
const argAfter = (req: AgentRequest, flag: string): string | undefined => req.extraArgs[req.extraArgs.indexOf(flag) + 1];

test('rules: OpenCode refuses edits outside the files of the role, and the rule file never stays', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const seen = new Map<Role, string | undefined>();
    const record = (req: AgentRequest, normal: () => void): void => {
      const file = path.join(req.cwd, RULE_DIR, `ds-factory-${req.role}.md`);
      seen.set(req.role, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);
      if (req.role === 'intake' || req.role === 'builder') assert.ok(!req.extraArgs.includes('--agent'), req.role);
      else assert.equal(argAfter(req, '--agent'), `ds-factory-${req.role}`);
      normal();
    };
    const all: Role[] = ['intake', 'planner', 'designer', 'spec-writer', 'builder', 'reviewer-code', 'reviewer-design', 'approver'];
    const run = agent(Object.fromEntries(all.map((role) => [role, record])));
    await toSpec(repo, id, run);
    const job = await drive(repo, id, run);
    assert.equal(job.stage, 'done', job.error);
    assert.deepEqual([seen.get('intake'), seen.get('builder')], [undefined, undefined]);
    const planner = seen.get('planner') ?? '';
    const deny = planner.indexOf('{ action: edit, resource: "*", effect: deny }');
    const allow = planner.indexOf(`{ action: edit, resource: "*jobs/${id}/plan.md", effect: allow }`);
    assert.ok(deny > 0 && allow > deny, planner);
    assert.match(seen.get('designer') ?? '', new RegExp(`\\*jobs/${id}/design/T1/previews/\\*"`));
    assert.match(seen.get('designer') ?? '', /^steps: 20$/m);
    assert.doesNotMatch(planner, /^steps:/m);
    assert.match(seen.get('reviewer-code') ?? '', /round-1\/review-code\.md/);
    assert.equal(gitOk(repo, ['ls-files', '.opencode']), '');
    assert.equal(fs.existsSync(path.join(repo, '.opencode')), false);
  });
});

test('rules: removed after a failure and a leftover never reaches the builder', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    let file = '';
    const job = await drive(repo, id, agent({
      planner: (req) => {
        file = path.join(req.cwd, RULE_DIR, 'ds-factory-planner.md');
        assert.ok(fs.existsSync(file));
        throw new Error('timed out');
      },
    }));
    assert.equal(job.stage, 'needs-human');
    assert.equal(fs.existsSync(path.join(repo, job.worktree, '.opencode')), false);
    await retryJob(repo, id);
    await toSpec(repo, id);
    // A run that was killed leaves its file behind.
    write(file, '---\ndescription: ds-factory role lock (temporary)\n---\n');
    let present = true;
    const done = await drive(repo, id, agent({ builder: (_r, normal) => { present = fs.existsSync(file); normal(); } }));
    assert.equal(present, false);
    assert.equal(done.stage, 'done', done.error);
  });
});

test('rules: files and flags of the person win', async () => {
  const lock = (over: Partial<Parameters<typeof lockRole>[0]> & { worktree: string }): ReturnType<typeof lockRole> =>
    lockRole({ harness: 'opencode', mode: 'cli', role: 'planner', jobId: '0001-x', logDir: path.join(over.worktree, 'logs'), allowed: ['plan.md'], extraArgs: [], designTool: 'Penpot', ...over });
  const env = createTestEnv('ds-factory-rules-');
  try {
    const worktree = path.join(env.root, 'wt');
    const own = path.join(worktree, RULE_DIR, 'reviewer.md');
    const sameName = path.join(worktree, RULE_DIR, 'ds-factory-planner.md');
    write(own, 'mine\n');
    const first = lock({ worktree });
    assert.ok(first && fs.existsSync(sameName));
    first.release();
    assert.equal(fs.existsSync(sameName), false);
    write(sameName, 'also mine\n');
    assert.equal(lock({ worktree }), undefined);
    removeLeftoverLocks(worktree);
    assert.deepEqual([fs.readFileSync(own, 'utf8'), fs.readFileSync(sameName, 'utf8')], ['mine\n', 'also mine\n']);
    fs.rmSync(sameName);

    assert.equal(lock({ worktree, extraArgs: ['--agent', 'mine'] }), undefined);
    assert.equal(lock({ worktree, extraArgs: ['--agent=mine'] }), undefined);
    assert.equal(lock({ worktree, harness: 'claude-code', extraArgs: ['--settings', 'mine.json'] }), undefined);
    assert.equal(lock({ worktree, mode: 'session' }), undefined);
    const chat = lock({ worktree, mode: 'session', harness: 'claude-code' });
    assert.equal(chat?.args[0], '--settings');
    chat!.release();
    for (const role of ['builder', 'intake'] as const) assert.equal(lock({ worktree, role }), undefined);

    const claude = lock({ worktree, harness: 'claude-code' });
    assert.equal(claude?.args[0], '--settings');
    assert.deepEqual(JSON.parse(fs.readFileSync(claude!.args[1], 'utf8')), { permissions: { deny: ['Edit(./**)', 'NotebookEdit', 'mcp__*'] } });
    claude!.release();
  } finally {
    env.cleanup();
  }
});

// --- Each role does only its own job -----------------------------------------

test('jobs: every role is told what is not its work, and design research belongs to the designer', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const run = agent({}, calls);
    await toSpec(repo, id, run);
    await drive(repo, id, run);
    const prompt = (role: Role): string => ofRole(calls, role)[0].prompt;
    const limits: Array<[Role, RegExp]> = [
      ['intake', /do not plan, design or write code/i],
      ['planner', /do not design and do not write code/i],
      ['designer', /do not write application code/i],
      ['spec-writer', /do not design and do not write code/i],
      ['builder', /do not change the plan, the design or the spec/i],
      ['reviewer-code', /do not fix anything/i],
      ['reviewer-design', /do not fix anything/i],
      ['approver', /do not fix anything/i],
    ];
    for (const [role, limit] of limits) assert.match(prompt(role), limit, role);
    assert.match(prompt('planner'), /no colors, fonts, sizes, spacing or layout/i);
    assert.doesNotMatch(prompt('planner'), /Skill: ui-research/);
    assert.match(prompt('designer'), /Skill: ui-research/);
  });
});

test('jobs: only the designer and the builder can reach the design tool', async () => {
  const env = createTestEnv('ds-factory-rules-');
  try {
    const rules = (role: Role, harness: string, designTool: string): string => {
      const lock = lockRole({ harness, mode: 'cli', role, worktree: env.root, jobId: '0001-x', logDir: path.join(env.root, 'logs'), allowed: ['x.md'], extraArgs: [], designTool });
      if (!lock) return '';
      const text = fs.readFileSync(harness === 'opencode' ? path.join(env.root, RULE_DIR, `ds-factory-${role}.md`) : lock.args[1], 'utf8');
      lock.release();
      return text;
    };
    for (const role of ['planner', 'spec-writer', 'reviewer-code', 'reviewer-design', 'approver'] as const) {
      const text = rules(role, 'opencode', 'my-canvas');
      // Penpot may be connected too, so not only the configured tool is refused.
      for (const tool of ['pencil', 'penpot', 'figma', 'my-canvas']) assert.ok(text.includes(`{ action: "${tool}_*", resource: "*", effect: deny }`), `${role} ${tool}`);
      assert.match(rules(role, 'claude-code', 'Penpot'), /"mcp__\*"/);
    }
    assert.doesNotMatch(rules('designer', 'opencode', 'Penpot'), /penpot/i);
    assert.doesNotMatch(rules('designer', 'claude-code', 'Penpot'), /mcp__/);
    assert.equal(rules('builder', 'opencode', 'Penpot'), '');
  } finally {
    env.cleanup();
  }
});

test('jobs: a planner that delivers a design stops the job', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const job = await drive(repo, id, agent({ planner: (req, normal) => { normal(); write(path.join(path.dirname(req.outputPath!), 'design', 'T1', 'previews', '01.png'), PNG); } }));
    assert.deepEqual([job.stage, job.reason], ['needs-human', 'agent-violation']);
    assert.match(job.error ?? '', /design\/T1\/previews\/01\.png/);
  });
});

test('protected: when the person changes the config during a run, a retry keeps the finished work', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const config = path.join(repo, '.ds-factory', 'config.yaml');
    const calls: AgentRequest[] = [];
    let edit = true;
    const run = agent({
      designer: (_req, normal) => {
        normal();
        if (edit) fs.appendFileSync(config, '# mine\n');
        edit = false;
      },
    }, calls);
    await drive(repo, id, run);
    await approveJob(repo, id);
    const job = await drive(repo, id, run);
    assert.equal(job.reason, 'agent-violation');
    assert.match(job.error ?? '', /^protected-modified: \.ds-factory\/config\.yaml changed during an agent run.*If these are your own edits, run retry: the finished work of the designer is kept/);
    await retryJob(repo, id);
    assert.equal((await drive(repo, id, run)).stage, 'design-review');
    assert.equal(ofRole(calls, 'designer').length, 1, 'the designer does not work again');
    // Only for the retry: a change that the person asks for is new work.
    await requestChanges(repo, id, 'Larger');
    await drive(repo, id, run);
    assert.equal(ofRole(calls, 'designer').length, 2);
  });
});

test('protected: when an agent also wrote where it may not, its work is not kept', async () => {
  await withRepo(async (repo, env) => {
    const id = brief(repo, env);
    const calls: AgentRequest[] = [];
    const run = agent({
      designer: (_req, normal) => {
        normal();
        if (ofRole(calls, 'designer').length > 1) return;
        fs.appendFileSync(path.join(repo, '.ds-factory', 'config.yaml'), '# x\n');
        write(path.join(jobDir(repo, id), 'spec.md'), 'mine');
      },
    }, calls);
    await drive(repo, id, run);
    await approveJob(repo, id);
    const { error = '' } = await drive(repo, id, run);
    assert.match(error, /^protected-modified: /);
    assert.doesNotMatch(error, /is kept/);
    await retryJob(repo, id);
    await drive(repo, id, run);
    assert.equal(ofRole(calls, 'designer').length, 2);
  });
});
