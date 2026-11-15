export interface RunnerResult {
  status: number | null;
  stdout: string;
  stderr: string;
}
export interface RunnerOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  tee?: boolean;
}
export type Runner = (
  cmd: string,
  args: string[],
  opts?: RunnerOptions,
) => Promise<RunnerResult> | RunnerResult;

export interface GateCounts {
  passed: number;
  skipped: number;
  failed: number;
}
export interface GateStep {
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'not_run';
  exitCode: number | null;
  durationMs: number;
  reason?: string;
}
/** What the gate tested: the output of scripts/affected.mjs. */
export interface GateAffected {
  full: boolean;
  pnpm: string[];
  cargo: string[];
  integration: boolean;
  deploy: boolean;
  reason: string;
}
export interface GateResult {
  schema: 1;
  sha: string;
  baseSha: string | null;
  branch: string;
  dirty: boolean;
  startedAt: string;
  finishedAt: string;
  versions: { node: string; pnpm: string; cargo: string };
  steps: GateStep[];
  tests: {
    unit: GateCounts;
    integration: GateCounts;
    cargo: { passed: number; ignored: number; failed: number };
  };
  /** Absent from results written before affected scoping. */
  affected?: GateAffected;
}
export interface BlockStep {
  name: string;
  status: GateStep['status'];
  exitCode?: number;
  reason?: string;
}
export interface BlockData {
  sha: string;
  verdict: 'PASS' | 'FAIL';
  finishedAt: string;
  dirty: boolean;
  steps: BlockStep[];
  tests: GateResult['tests'];
  /** One-line text of the affected set; absent from blocks written before affected scoping. */
  affected?: string;
}
export interface GateOptions {
  argv?: string[];
  env?: Record<string, string | undefined>;
  runner?: Runner;
  root?: string;
  now?: () => Date;
  nodeVersion?: string;
  /** Resolves the affected set from scripts/affected.mjs arguments (`--full` or `--base <sha>`). */
  affected?: (argv: string[]) => GateAffected;
  log?: (message: string) => void;
  err?: (message: string) => void;
}

export const MARKER_START: string;
export const MARKER_END: string;
export const SCHEMA: 1;
export const REQUIRED_ENV: [string, string][];
export const REQUIRED_TOOLS: [string, string][];
export function execRunner(
  cmd: string,
  args: string[],
  opts?: RunnerOptions,
): Promise<RunnerResult>;
export function parseArgs(argv: string[]): { pr?: string; allowDirty: boolean; error?: string };
export function preflight(
  env: Record<string, string | undefined>,
  probe: Runner,
): Promise<{ missing: string[]; message: string; cargo: string }>;
export function touchesDeploy(files: string[]): boolean;
export function blockData(result: GateResult): BlockData;
export function renderBlock(result: GateResult): string;
export function parseBlock(text: string): BlockData | null;
export function spliceBlock(body: string, block: string): string;
export function runGate(
  opts?: GateOptions,
): Promise<{ exitCode: number; result?: GateResult; block?: string }>;
