export interface NotPassedResult {
  total: number;
  notPassed: string[];
}
export interface StatusCounts {
  passed: number;
  skipped: number;
  failed: number;
}
export interface CargoCounts {
  passed: number;
  ignored: number;
  failed: number;
}
export interface DirSummary extends StatusCounts {
  reports: number;
  total: number;
  offenders: string[];
}
export function findNotPassed(report: unknown): NotPassedResult;
export function countStatuses(report: unknown): StatusCounts & { notPassed: string[] };
export function summarizeDir(dir: string): DirSummary;
export function parseCargoCounts(output: string): CargoCounts;
export function run(args: string[]): number;
