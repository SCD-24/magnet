export interface IntegrationSummary {
  vitest: { passed: number; skipped: number; failed: number };
  cargo: { passed: number; ignored: number; failed: number };
}
export function runIntegration(): { status: number; summary: IntegrationSummary | undefined };
export function main(): number;
