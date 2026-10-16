export interface NotPassedResult {
  total: number;
  notPassed: string[];
}
export function findNotPassed(report: unknown): NotPassedResult;
export function run(args: string[]): number;
