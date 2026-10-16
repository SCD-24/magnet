export interface Finding {
  line: number;
  rule: string;
  text: string;
}
export function mountRoots(valuesText?: string): string[];
export function scanRendered(rendered: string, roots?: string[]): Finding[];
export function run(args: string[]): number;
