export interface ShardRun {
  name: string;
  env: Record<string, string>;
  args: string[];
  listArgs: string[];
  /** Shards only: the same selection without `--shard`. */
  fullListArgs?: string[];
}

export interface ShardPlan {
  blobDir: string;
  behavioural: ShardRun[];
  visual: ShardRun | null;
  hasFilters: boolean;
  warnings: string[];
}

export interface RunResult {
  name: string;
  code: number;
  expected: number;
  blobs: number;
}

export interface MergedStats {
  expected?: number;
  unexpected?: number;
  flaky?: number;
  skipped?: number;
}

export function planShards(options?: {
  shards?: number;
  args?: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
}): ShardPlan;

export function parseShards(raw: string | undefined): number | undefined;

export function parseListTotal(text: string): number;

export function summarise(
  stats: MergedStats | null,
  runResults: RunResult[],
  expectedTotal: number,
  shape?: string,
): { failures: string[]; line: string };

export function prepareMergeOutput(jsonFile: string): void;

export function main(options?: {
  env?: Record<string, string | undefined>;
  argv?: string[];
}): Promise<number>;
