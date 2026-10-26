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
/** The `cargo metadata --no-deps --format-version 1` fields the runner reads. */
export interface CargoMetadata {
  packages: CargoPackage[];
}
/** One `cargo test -p pkg --test ...` invocation and the features it needs. */
export interface CargoTestRun {
  pkg: string;
  tests: string[];
  features: string[];
}
export interface CargoTestSelection {
  runs: CargoTestRun[];
  skipped: { pkg: string; target: string; features: string[] }[];
  /** Selected packages that are absent from the metadata or have no runnable test target. */
  missing: string[];
  /** Enabled features that no selected test target requires. */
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
