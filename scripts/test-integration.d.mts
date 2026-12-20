export interface IntegrationSummary {
  vitest: { passed: number; skipped: number; failed: number };
  cargo: { passed: number; ignored: number; failed: number };
}
export interface CargoTarget {
  name: string;
  kind: string[];
  'required-features'?: string[];
}
export interface CargoPackage {
  name: string;
  targets: CargoTarget[];
}
export interface CargoMetadata {
  packages: CargoPackage[];
}
export interface CargoTestRun {
  pkg: string;
  tests: string[];
  features: string[];
}
export interface CargoTestSelection {
  runs: CargoTestRun[];
  skipped: { pkg: string; target: string; features: string[] }[];
  missing: string[];
  unknownFeatures: string[];
}
export function selectCargoTests(
  metadata: CargoMetadata,
  packages: string[],
  enabledFeatures: string[],
): CargoTestSelection;
export function cargoSelectionProblems(selection: CargoTestSelection): string[];
export function runIntegration(): { status: number; summary: IntegrationSummary | undefined };
export function main(): number;
