import { ROLES, type DesignSection, type ProjectSection, type Role } from '../core/types.js';
import { DS_DESIGNER, DS_DESIGNER_NOTES, isDsDesigner } from '../core/dsDesigner.js';
import { TYPE_IDS } from '../core/stacks.js';
import { HARNESS_COMMANDS } from './detect.js';
import type { ModelChoice, RulesAnswers, SetupAnswers } from './types.js';

export const PLACEHOLDER_MODELS: ModelChoice = {
  fast: 'provider/fast-model',
  smart: 'provider/smart-model',
  vision: 'provider/vision-model',
};

/** `claude -p` denies every action that needs approval unless a permission mode is set. */
export const CLAUDE_UNATTENDED_ARGS = ['--permission-mode', 'auto'];

export const STANDARD_ROLE_ALIASES: Record<Role, keyof ModelChoice> = {
  intake: 'fast',
  planner: 'smart',
  designer: 'vision',
  'spec-writer': 'smart',
  builder: 'smart',
  'reviewer-code': 'smart',
  'reviewer-design': 'vision',
  approver: 'smart',
};

const PREVIEW_NOTE = 'Export raster PNG/JPG/WebP previews and put the editable source link in notes.md.';

/** Accepts a product name or an MCP server name. */
export function designFor(tool: string): DesignSection {
  if (isDsDesigner(tool)) return { tool: DS_DESIGNER, notes: DS_DESIGNER_NOTES };
  const intro = 'Use the design tool MCP configured in your harness.';
  if (/penpot/i.test(tool)) return { tool: 'Penpot', notes: `${intro} Put the file link in notes.md. ${PREVIEW_NOTE}` };
  if (/pencil|pen\.dev/i.test(tool)) {
    return {
      tool: 'Pencil (pen.dev)',
      notes: `${intro} Save the editable .pen file in the task folder and put its path in notes.md. ${PREVIEW_NOTE}`,
    };
  }
  return { tool: tool.trim(), notes: `${intro} ${PREVIEW_NOTE}` };
}

export function defaultAnswers(project: ProjectSection): SetupAnswers {
  return {
    harnesses: [{ name: 'opencode', models: PLACEHOLDER_MODELS }],
    defaultHarness: 'opencode',
    mode: 'session',
    design: designFor(DS_DESIGNER),
    project,
    rules: {},
    delivery: 'local',
    baseBranch: 'auto',
  };
}

function yamlStr(value: string): string {
  return JSON.stringify(value);
}

function yamlList(items: string[]): string {
  return items.length === 0 ? '[]' : `[ ${items.map(yamlStr).join(', ')} ]`;
}

export function renderConfig(answers: SetupAnswers): string {
  const { project } = answers;
  const lines: string[] = [];
  lines.push('# ds-factory configuration. This file is protected: agents may not modify it.');
  lines.push('# Change it with "ds-factory init --reconfigure", or edit it here. Docs: see the package README.');
  lines.push('project:');
  lines.push(`  root: ${yamlStr(project.root)}`);
  if (project.type) lines.push(`  type: ${project.type} # ${TYPE_IDS.join(' | ')}`);
  if (project.stack) lines.push(`  stack: ${project.stack} # the technology; agents never change it`);
  lines.push(`  setup: ${yamlList(project.setup)}`);
  lines.push(`  checks: ${yamlList(project.checks)}`);
  if (project.dev) {
    lines.push('  dev:');
    lines.push(`    command: ${yamlStr(project.dev.command)} # must contain {port}`);
    lines.push(`    url: ${yamlStr(project.dev.url)} # must contain {port}; public routes only`);
  } else if (project.dev === false) {
    lines.push(`  dev: false # ${project.stack === 'flutter' ? 'looked at on an emulator or a phone' : 'the app cannot be opened in a browser, so nobody compares it with the design'}`);
  } else {
    lines.push('  # Needed for design jobs: how ds-factory starts the app, to compare it with the design. "dev: false" = it cannot be opened in a browser.');
    lines.push('  # dev:');
    lines.push('  #   command: "npm run dev -- --port {port}"');
    lines.push('  #   url: "http://localhost:{port}"');
  }
  lines.push('');
  lines.push('design:');
  lines.push(`  tool: ${yamlStr(answers.design.tool)}`);
  lines.push(`  notes: ${yamlStr(answers.design.notes)}`);
  const max = answers.design.max_tokens;
  lines.push(`  ${max ? '' : '# '}max_tokens: ${max ?? 3000000} # for one design task, checked after every conversation; then ds-factory asks you`);
  const { directions, critic_rounds: rounds, final_look: last } = answers.design;
  lines.push(`  ${directions === undefined ? '# ' : ''}directions: ${directions ?? false} # true = for a new look, three rough layouts first, and you pick one`);
  lines.push(`  ${rounds === undefined ? '# ' : ''}critic_rounds: ${rounds ?? 2} # how often a critic may send a design back before you see it; 0 = no critic`);
  lines.push(`  ${last === undefined ? '# ' : ''}final_look: ${last ?? true} # you see the finished app before it is delivered`);
  lines.push('');
  lines.push(`base_branch: ${yamlStr(answers.baseBranch)} # jobs start from and deliver to this branch; "auto" = origin HEAD, else main/master`);
  lines.push('# approvals: dashboard # approvals count only in the dashboard, and not from a terminal or a chat');
  lines.push('');
  lines.push('# mode: session = one chat of yours leads the job, and each role is a helper of that chat with an empty memory. The model of the chat does the work; the ids below are not used.');
  lines.push('#   To open the chat yourself (for example in a desktop app), add `session: { open: false }` to the harness. `limit: 40%` there sets how much of the model\'s memory the chat may fill before the job moves to a new chat.');
  lines.push('# mode: cli     = ds-factory runs the harness itself, with the models below. Agents run unattended, as your user account.');
  lines.push('#   opencode    -> `opencode run --format json --auto --model <id> ...`');
  lines.push('#   claude-code -> `claude -p --output-format json --model <id> <extra_args>`');
  lines.push('# models map aliases (fast/smart/vision or any name you use in roles) to real model ids.');
  lines.push(`default_harness: ${answers.defaultHarness}`);
  lines.push('harnesses:');
  for (const harness of answers.harnesses) {
    lines.push(`  ${harness.name}:`);
    lines.push(`    command: ${HARNESS_COMMANDS[harness.name]}`);
    lines.push(`    mode: ${answers.mode}`);
    lines.push('    models:');
    lines.push(`      fast: ${yamlStr(harness.models.fast)}`);
    lines.push(`      smart: ${yamlStr(harness.models.smart)}`);
    lines.push(`      vision: ${yamlStr(harness.models.vision)} # must accept images`);
    if (harness.name === 'claude-code' && answers.mode === 'cli') {
      lines.push(`    extra_args: ${yamlList(CLAUDE_UNATTENDED_ARGS)} # without a permission mode, claude -p cannot edit files`);
    }
  }
  lines.push('');
  lines.push('# Roles may override the harness: `planner: { model: smart, harness: claude-code }`.');
  lines.push('roles:');
  for (const role of ROLES) lines.push(`  ${role}: { model: ${STANDARD_ROLE_ALIASES[role]} }`);
  lines.push('');
  lines.push('# delivery: auto | github | local. local needs no GitHub account or git identity.');
  lines.push('# github needs your git user.name/user.email, an origin remote and gh auth. auto = github when those are ready, else local.');
  lines.push(`delivery: ${answers.delivery}`);
  lines.push('merge_method: squash # squash | merge | rebase (GitHub delivery only)');
  lines.push('max_rounds: 3 # shared build+review round budget; gate fail or review CHANGES consumes a round');
  lines.push('');
  return lines.join('\n');
}

/** Only answered lines are written: agents read this file, so it must not contain blanks to fill in. */
export function renderRules(rules: RulesAnswers, project: ProjectSection): string {
  const answered: Array<[string, string | undefined]> = [
    ['Project type', rules.type],
    ['Platforms', rules.platforms],
    ['Frontend tech stack', rules.stack],
    ['Styling/UI', rules.styling],
    ['Lint/format/typecheck commands', project.checks.map((c) => `\`${c}\``).join(', ')],
  ];
  const conventions = answered.flatMap(([label, value]) => {
    const text = value?.replace(/\s+/g, ' ').trim();
    return text ? [`- ${label}: ${text}`] : [];
  });
  return `# Project Rules

## Must follow
- Responses/artifacts short and direct. No filler. Token discipline.
- Work only in requested scope.
- Do not write \`docs/references/**\` or \`.ds-factory/config.yaml\`.

## Coding conventions
${[...conventions, '- Follow the conventions already used in this repository.'].join('\n')}

## Future rules
- <!-- Add new rules here. Keep each rule short and testable. -->
`;
}
