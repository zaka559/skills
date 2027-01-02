import type { DsDesignerState } from '../core/dsDesigner.js';
import type { DesignSection, ProjectConfig, ProjectSection, ProjectType } from '../core/types.js';

export type HarnessName = 'opencode' | 'claude-code';
type HarnessMode = 'cli' | 'session';
export type PresetName = 'free' | 'low' | 'premium';

export interface ModelInfo {
  /** `provider/model`, as the harness expects it. */
  id: string;
  provider: string;
  /** Found in the model catalogue. */
  known: boolean;
  /** undefined = unknown */
  vision?: boolean;
  /** May be used by presets. */
  eligible: boolean;
  /** USD per million tokens. */
  inputPrice?: number;
  outputPrice?: number;
  released?: string;
}

export interface ModelChoice {
  fast: string;
  smart: string;
  vision: string;
}

export interface McpServer {
  name: string;
  connected: boolean;
}

export interface HarnessDetection {
  name: HarnessName;
  command: string;
  installed: boolean;
  version?: string;
  models: ModelInfo[];
  /** undefined = could not be checked */
  mcp?: McpServer[];
}

/** Answers for docs/rules.md. */
export interface RulesAnswers {
  type?: string;
  platforms?: string;
  stack?: string;
  styling?: string;
}

export interface Detection {
  harnesses: HarnessDetection[];
  /** undefined = could not be checked */
  dsDesigner?: DsDesignerState;
  project: ProjectSection;
  rules: RulesAnswers;
  notes: string[];
}

export interface HarnessAnswers {
  name: HarnessName;
  models: ModelChoice;
}

export interface SetupAnswers {
  harnesses: HarnessAnswers[];
  defaultHarness: HarnessName;
  mode: HarnessMode;
  design: DesignSection;
  project: ProjectSection;
  rules: RulesAnswers;
  delivery: ProjectConfig['delivery'];
  /** "auto" or a branch name. */
  baseBranch: string;
}

/** Command line flags that answer a question. */
export interface SetupFlags {
  type?: ProjectType;
  /** Only for a new project. */
  stack?: string;
  harness?: HarnessName;
  mode?: HarnessMode;
  modelFast?: string;
  modelSmart?: string;
  modelVision?: string;
  designTool?: string;
  delivery?: ProjectConfig['delivery'];
  base?: string;
}
