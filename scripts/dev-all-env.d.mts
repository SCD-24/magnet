export const OPTIONAL_ENV_KEYS: readonly string[];
export interface EnvReport {
  missing: string[];
  empty: string[];
}
export function parseEnv(text: string): Record<string, string>;
export function validateEnv(
  exampleText: string,
  envText: string,
  optional?: readonly string[],
): EnvReport;
export function formatEnvReport(report: EnvReport): string;
export function interpolate(value: string, env: Record<string, string>): string;
