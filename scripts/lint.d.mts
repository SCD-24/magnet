export interface LintStep {
  name: string;
  cmd: string;
  args: string[];
}
export const LINT_STEPS: LintStep[];
export function main(): number;
