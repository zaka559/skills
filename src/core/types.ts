export type Role =
  | 'intake'
  | 'planner'
  | 'designer'
  | 'spec-writer'
  | 'builder'
  | 'reviewer-code'
  | 'reviewer-design'
  | 'approver';

export const ROLES: Role[] = [
  'intake',
  'planner',
  'designer',
  'spec-writer',
  'builder',
  'reviewer-code',
  'reviewer-design',
  'approver',
];

export type Stage =
  | 'intake'
  | 'needs-info'
  | 'plan'
  | 'plan-review'
  | 'design'
  | 'direction-review'
  | 'design-review'
  | 'spec'
  | 'build'
  | 'gate'
  | 'review'
  | 'approve'
  | 'final-review'
  | 'delivering'
  | 'needs-human'
  | 'rejected'
  | 'done';

export const RUNNABLE_STAGES: Stage[] = [
  'intake',
  'plan',
  'design',
  'spec',
  'build',
  'gate',
  'review',
  'approve',
  'delivering',
];

export const WAITING_STAGES: Stage[] = [
  'needs-info',
  'plan-review',
  'direction-review',
  'design-review',
  'final-review',
  'needs-human',
];

export const TERMINAL_STAGES: Stage[] = ['rejected', 'done'];

export interface HarnessSessionConfig {
  /** false = only print what to paste. Default: open the chat that leads the job in a new window. */
  open?: boolean;
  /** When the chat that leads the job is full: a number of tokens, or a part of the model's memory such as "40%". */
  limit?: number | string;
  command?: string; // each role gets a window with this command instead of a helper. It runs instead of the harness command; placeholders: {prompt} {output} {role} {model} {job} {cwd}
}

export interface HarnessConfig {
  command: string;
  mode?: 'cli' | 'session';
  session?: HarnessSessionConfig;
  extra_args?: string[];
  models: Record<string, string>;
}

export interface RoleConfig {
  model: string;
  harness?: string;
}

interface DevConfig {
  command: string;
  url: string;
}

/** Something that the technology of the project needs and this computer does not have. */
export interface Missing {
  what: string;
  /** The command or the address that solves it. */
  fix: string;
  /** false = only a reminder */
  blocks: boolean;
}

export type ProjectType = 'website' | 'web-app' | 'mobile-app';
export type StackId = 'react-vite' | 'nextjs' | 'blazor-wasm' | 'blazor-web-app' | 'flutter';

export interface ProjectSection {
  root: string;
  /** Both are left out in older configs and for a technology that is not in core/stacks.ts. */
  type?: ProjectType;
  stack?: StackId;
  setup: string[];
  checks: string[];
  /** How to start the app for the pictures. false = it cannot be opened in a browser, and the person knows that. */
  dev?: DevConfig | false;
}

export interface DesignSection {
  tool: string;
  notes: string;
  /** Tokens for one design task before ds-factory asks how to go on. Default: MAX_TASK_TOKENS in engine.ts. */
  max_tokens?: number;
  /** true = three rough directions to choose from before a new look is designed. Default: one design at once. */
  directions?: boolean;
  /** How often the critic may send a design back before the person sees it. 0 = no critic. Default: CRITIC_ROUNDS in engine.ts. */
  critic_rounds?: number;
  /** false = deliver without showing the finished app to the person first. */
  final_look?: boolean;
}

/** Where the person decided. A "chat" command was typed by an agent, which should have been told to. */
export type DecidedIn = 'dashboard' | 'terminal' | 'chat';

export interface ProjectConfig {
  /** dashboard = approvals from a terminal or a chat are refused. Default: anywhere. */
  approvals?: 'anywhere' | 'dashboard';
  project: ProjectSection;
  design: DesignSection;
  base_branch: string;
  default_harness: string;
  harnesses: Record<string, HarnessConfig>;
  roles: Partial<Record<Role, RoleConfig>>;
  delivery: 'auto' | 'github' | 'local';
  merge_method: 'squash' | 'merge' | 'rebase';
  max_rounds: number;
}

export type PageSize = 'desktop' | 'phone';
export const PAGE_SIZES: PageSize[] = ['desktop', 'phone'];

/** One HTML page of a design task. Only jobs that design with ds-designer have them. */
export interface PlanPage {
  /** In the folder of the task, such as "home.html". */
  file: string;
  title: string;
  sizes: PageSize[];
}

export interface PlanTask {
  id: string;
  title: string;
  goal: string;
  deliverable: string;
  /** Empty in develop jobs. */
  tool: string;
  done_when: string;
  app_routes: string[];
  pages?: PlanPage[];
}

/** "design" jobs have design tasks that a human approves. "develop" jobs go from the approved plan to the spec. */
export type JobType = 'design' | 'develop';
export const JOB_TYPES: JobType[] = ['design', 'develop'];

export interface IntakeResult {
  decision: 'ACCEPT' | 'NEEDS-INFO' | 'REJECT';
  risk: 'low' | 'medium' | 'high';
  surfaces: Array<'ui' | 'security'>;
  scope: string;
  design_kind: 'new' | 'extend' | 'redesign';
  type?: JobType;
  type_reason?: string;
  questions?: string[];
  reason?: string;
}

interface UsageRecord {
  role: Role;
  stage: Stage;
  startedAt: string;
  seconds: number;
  tokens?: number;
  costUsd?: number;
}

/** The last thing that the person decided, so that the chat that leads the job hears about it. */
export interface PersonDecision {
  /** After "The person", such as "approved the plan". */
  did: string;
  note?: string;
  via: DecidedIn;
  at: string;
}

/** One of the rough layouts that the person chooses from. */
export interface Direction {
  id: 'A' | 'B' | 'C';
  name: string;
  idea: string;
}

/** Where the check of the current design task stands, so that a stopped run goes on in the right place. */
export interface CriticState {
  task: string;
  /** How often the design went back. */
  sent: number;
  next: 'critic' | 'designer' | 'human';
  passed?: boolean;
  /** The last findings were not corrected, because the token limit was reached. */
  open?: boolean;
  /** Why the critic could not check the design. */
  problem?: string;
  /** What ds-designer noticed in the pages and could not decide. The critic looks at it. */
  hints?: string[];
  /**
   * The moving effect of the plan in these pages: there are pictures of some moments, nothing moved, or no pictures
   * could be made. Left out = no effect, or no real pages.
   */
  movement?: 'pictures' | 'still' | 'unseen';
}

export interface Job {
  id: string;
  title: string;
  source: 'github' | 'local';
  issue?: number;
  issueUrl?: string;
  stage: Stage;
  createdAt: string;
  updatedAt: string;
  baseBranch: string;
  baseSha: string;
  branch: string;
  worktree: string;
  config: ProjectConfig;
  deliveryMode: 'github' | 'local';
  risk?: 'low' | 'medium' | 'high';
  surfaces?: Array<'ui' | 'security'>;
  scope?: string;
  designKind?: 'new' | 'extend' | 'redesign';
  /** Not set before intake, and in jobs of older versions. Read it with jobType(). */
  type?: JobType;
  typeBy?: 'you' | 'intake';
  typeReason?: string;
  planHash?: string;
  /** The direction that the person picked. */
  direction?: Direction & { note?: string };
  critic?: CriticState;
  /** Where the approved pages are kept after the delivery, relative to the project. */
  keptDesign?: string;
  /** What the person approved, oldest first. */
  decisions?: Array<{ what: string; via: DecidedIn; at: string }>;
  /** Of any kind, also a change request or a stop. */
  lastDecision?: PersonDecision;
  /** Places for photos that are still empty in the pages of a design task, as "hero (1200 x 800)". */
  missingPhotos?: Record<string, string[]>;
  /** Needed for the build and not there when the plan was ready. The build checks again. */
  missing?: Missing[];
  /** What the person does before "flutter run" at the final look, because no phone was there. */
  phoneStart?: string;
  /** The folder of the brief in docs/references. Its pictures are only for the jobs of this brief. */
  references?: string;
  /** The Motif board that the brief names. Its copy is in the folder "motif" of the job. */
  motif?: string;
  /** Pictures that the person added. The others were made by the designer. */
  ownArtwork?: string[];
  taskIndex: number;
  taskApprovals: Record<string, string>;
  designHash?: string;
  round: number;
  /** Why the builder works again, from round 2 on. */
  sentBack?: string;
  feedbackCount: number;
  redesignCount: number;
  resumeStage?: Stage;
  reason?: string;
  question?: string;
  error?: string;
  prUrl?: string;
  prNumber?: number;
  builderSessionId?: string;
  /** Finished work of a role whose run was stopped only because the person changed files. A retry checks it and does not repeat it. */
  keptWork?: { role: Role; task?: string; hash: string };
  /** Job-branch commit that last passed the gate. Only this commit may be reviewed or delivered. */
  gatedSha?: string;
  /** Commit the runtime created by merging a moved base into the job branch; needs a re-gate before delivery. */
  syncedSha?: string;
  /** Review files written by a reviewer run, keyed by path, with the file hash and the commit reviewed. */
  reviews?: Record<string, { hash: string; head: string }>;
  questionAt?: string;
  questionMarker?: string;
  metrics: UsageRecord[];
}

export interface AgentUsage {
  tokens?: number;
  costUsd?: number;
}

/** A picture that the agent exported from the design tool. */
export interface Picture {
  shape: string;
  data: Buffer;
}

/** What happened in a run, for harnesses that report every step. */
export interface RunReport {
  steps: number;
  tokens: number;
  costUsd: number;
  /** Messages of the agent, in order. */
  texts: string[];
  pictures: Picture[];
  error?: string;
  /** The provider refuses more work for now, so trying again at once is useless. */
  limited?: boolean;
}

export interface AgentResult {
  text: string;
  sessionId?: string;
  usage?: AgentUsage;
  report?: RunReport;
}

export interface LeadRequest {
  jobId: string;
  /** The chat that leads works in the project folder, not in the worktree. */
  cwd: string;
  extraArgs: string[];
  /** Where a helper leaves its notes when the task is too long for one memory. */
  progress?: string;
  /** Why this role works again, in one line for the chat. */
  again?: string;
}

export interface AgentRequest {
  role: Role;
  /** Design task, for the name of the log. */
  taskId?: string;
  prompt: string;
  cwd: string;
  harness: string;
  mode?: 'cli' | 'session';
  command: string;
  extraArgs: string[];
  /** Only for runs that ds-factory starts itself. In chat mode the chat has its own model. */
  modelId: string;
  sessionCommand?: string;
  /** Chat mode: open a new window, for the chat that leads the job or with `sessionCommand` for this role. */
  openChat?: boolean;
  /** Chat mode: a helper of the chat that leads the job does the work. */
  lead?: LeadRequest;
  /** First message of a chat window, instead of the one that points to the instruction file. */
  firstMessage?: string;
  /** Chat mode: writes the handoff with this next step, and returns its path. */
  handoff?: (next: string) => string;
  sessionId?: string;
  timeoutMs: number;
  logDir: string;
  outputPath?: string;
  /** ds-factory takes the pictures of the design after the run, so nobody has to wait for them. */
  picturesLater?: boolean;
}
