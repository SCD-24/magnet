import { describe, expect, it } from 'vitest';
import {
  cargoSelectionProblems,
  selectCargoTests,
  type CargoMetadata,
} from '../scripts/test-integration.mjs';

/** Minimal `cargo metadata --no-deps` shape: two selected packages, one gated target, one bystander. */
const metadata: CargoMetadata = {
  packages: [
    {
      name: 'policy-guard',
      targets: [
        { name: 'policy-guard', kind: ['lib'] },
        { name: 'approvals', kind: ['test'] },
        { name: 'decide', kind: ['test'] },
      ],
    },
    {
      name: 'computer-runtime',
      targets: [
        { name: 'computer-runtime', kind: ['bin'] },
        { name: 'control', kind: ['test'] },
        { name: 'driver_firecracker', kind: ['test'], 'required-features': ['firecracker-it'] },
        { name: 'execute', kind: ['test'] },
        { name: 'bench', kind: ['bench'] },
      ],
    },
    {
      name: 'vm-daemon',
      targets: [{ name: 'lifecycle', kind: ['test'] }],
    },
  ],
};

const PACKAGES = ['policy-guard', 'computer-runtime'];

describe('selectCargoTests', () => {
  it('skips targets whose required-features are not enabled and lists the rest per package', () => {
    const { runs, skipped } = selectCargoTests(metadata, PACKAGES, []);
    expect(runs).toEqual([
      { pkg: 'policy-guard', tests: ['approvals', 'decide'], features: [] },
      { pkg: 'computer-runtime', tests: ['control', 'execute'], features: [] },
    ]);
    expect(skipped).toEqual([
      { pkg: 'computer-runtime', target: 'driver_firecracker', features: ['firecracker-it'] },
    ]);
  });

  it('includes gated targets once their features are enabled', () => {
    const { runs, skipped } = selectCargoTests(metadata, PACKAGES, ['firecracker-it']);
    expect(skipped).toEqual([]);
    expect(runs[1]).toEqual({
      pkg: 'computer-runtime',
      tests: ['control', 'driver_firecracker', 'execute'],
      features: ['firecracker-it'],
    });
    // Only the package that needs the feature passes it to cargo.
    expect(runs[0]?.features).toEqual([]);
  });

  it('ignores non-test kinds and packages outside the selection', () => {
    const { runs, skipped } = selectCargoTests(metadata, PACKAGES, []);
    const names = runs.flatMap((r) => r.tests);
    expect(names).not.toContain('policy-guard');
    expect(names).not.toContain('computer-runtime');
    expect(names).not.toContain('bench');
    expect(names).not.toContain('lifecycle');
    expect(runs.map((r) => r.pkg)).toEqual(PACKAGES);
    expect(skipped.map((s) => s.pkg)).not.toContain('vm-daemon');
  });

  it('reports a package without test targets or absent from the metadata as missing', () => {
    const selection = selectCargoTests(
      { packages: [{ name: 'lib-only', targets: [{ name: 'lib-only', kind: ['lib'] }] }] },
      ['lib-only', 'renamed-away'],
      [],
    );
    expect(selection.runs).toEqual([]);
    expect(selection.missing).toEqual(['lib-only', 'renamed-away']);
    expect(cargoSelectionProblems(selection)).toEqual([
      'no Rust integration test targets found for: lib-only, renamed-away',
    ]);
  });

  it('is complete for the real selection: every package runs and no problem is reported', () => {
    const selection = selectCargoTests(metadata, PACKAGES, []);
    expect(selection.missing).toEqual([]);
    expect(selection.unknownFeatures).toEqual([]);
    expect(cargoSelectionProblems(selection)).toEqual([]);
  });

  it('reports an enabled feature that no selected target requires (a typo would silently skip)', () => {
    const selection = selectCargoTests(metadata, PACKAGES, ['firecracker-ti']);
    expect(selection.unknownFeatures).toEqual(['firecracker-ti']);
    expect(selection.skipped.map((s) => s.target)).toEqual(['driver_firecracker']);
    expect(cargoSelectionProblems(selection)).toEqual([
      'INTEGRATION_CARGO_FEATURES names features no integration target requires: firecracker-ti',
    ]);
    // A feature required by a non-selected package is unknown for this selection too.
    expect(
      selectCargoTests(metadata, ['policy-guard'], ['firecracker-it']).unknownFeatures,
    ).toEqual(['firecracker-it']);
  });

  it('skips a target only when some required feature is missing', () => {
    const multi: CargoMetadata = {
      packages: [
        {
          name: 'p',
          targets: [{ name: 'both', kind: ['test'], 'required-features': ['a', 'b'] }],
        },
      ],
    };
    expect(selectCargoTests(multi, ['p'], ['a']).skipped).toEqual([
      { pkg: 'p', target: 'both', features: ['a', 'b'] },
    ]);
    expect(selectCargoTests(multi, ['p'], ['a', 'b']).runs).toEqual([
      { pkg: 'p', tests: ['both'], features: ['a', 'b'] },
    ]);
  });
});
