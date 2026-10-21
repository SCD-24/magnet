export interface LintStep {
  name: string;
  cmd: string;
  args: string[];
}
export const LINT_STEPS: LintStep[];
export function selectSteps(only?: string[]): LintStep[];
export function main(argv?: string[]): number;
