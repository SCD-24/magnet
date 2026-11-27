export interface ServiceSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}
export interface LinePrefixer {
  push(chunk: string): void;
  flush(): void;
}
export function buildServiceList(
  manifest: { services: any[] },
  dotenv: Record<string, string>,
  options: { composeDir: string; tlsDir?: string },
): ServiceSpec[];
export interface ComposePsEntry {
  service: string;
  state: string;
  exitCode: number;
}
export function missingInfra(expected: string[], running: string[], completed?: string[]): string[];
export function parseComposePs(text: string): ComposePsEntry[];
export function infraStatus(entries: ComposePsEntry[]): {
  running: string[];
  completed: string[];
};
export function infraServices(
  composeServices: string[],
  manifest: { services?: { name: string }[] },
): string[];
export function composeUpArgs(services: string[]): string[];
export function parseServiceLines(text: string): string[];
export function createLinePrefixer(label: string, write: (line: string) => void): LinePrefixer;
export function composeVaultCaPath(composeDir: string, dotenv: Record<string, string>): string;
