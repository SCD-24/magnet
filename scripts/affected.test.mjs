/**
 * Tests for affected.mjs. Run with: node --test scripts/affected.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAffected,
  formatCargoFlags,
  formatPnpmFlags,
  resolveAffected,
} from './affected.mjs';

const PNPM_GRAPH = [
  { name: '@magnet/guard-proto', dir: 'packages/guard-proto', deps: [] },
  { name: '@magnet/lib', dir: 'packages/lib', deps: ['@magnet/guard-proto'] },
  { name: '@magnet/api', dir: 'services/api', deps: ['@magnet/lib'] },
  { name: '@magnet/web', dir: 'apps/web', deps: [] },
];
const CARGO_GRAPH = [
  { name: 'guard-proto', dir: 'crates/guard-proto', deps: [] },
  { name: 'service-kit', dir: 'crates/service-kit', deps: ['guard-proto'] },
  { name: 'policy-guard', dir: 'services/policy-guard', deps: ['service-kit'] },
  { name: 'call-shape', dir: 'crates/call-shape', deps: [] },
];
const GRAPHS = { pnpmGraph: PNPM_GRAPH, cargoGraph: CARGO_GRAPH };
const ALL_PNPM = ['@magnet/api', '@magnet/guard-proto', '@magnet/lib', '@magnet/web'];
const ALL_CARGO = ['call-shape', 'guard-proto', 'policy-guard', 'service-kit'];
const BASE_SHA = 'abc1234def';
const HEAD_SHA = 'fff9999eee';

const FILES = {
  'pnpm-workspace.yaml':
    "packages:\n  - packages/*\n  - 'services/*'\n  - infra\nhoistPattern:\n  - '*'\n",
  'packages/guard-proto/package.json': '{"name":"@magnet/guard-proto"}',
  'packages/lib/package.json':
    '{"name":"@magnet/lib","dependencies":{"@magnet/guard-proto":"workspace:*","x":"^1"}}',
  'services/api/package.json':
    '{"name":"@magnet/api","devDependencies":{"@magnet/lib":"workspace:^"}}',
};
const DIRS = { packages: ['guard-proto', 'lib'], services: ['api', 'policy-guard'] };
const METADATA = JSON.stringify({
  workspace_root: '/repo',
  packages: [
    { name: 'service-kit', manifest_path: '/repo/crates/service-kit/Cargo.toml', dependencies: [] },
    {
      name: 'policy-guard',
      manifest_path: '/repo/services/policy-guard/Cargo.toml',
      dependencies: [{ name: 'service-kit', path: '/repo/crates/service-kit' }, { name: 'tokio' }],
    },
  ],
});

/**
 * Builds injected I/O around a fake command table.
 * @param {{ argv?: string[], env?: Record<string, string>, diff?: string, overrides?: Record<string, {status: number, stdout: string}> }} opts - fake setup.
 * @returns {{ io: object, calls: string[] }} resolver I/O and the recorded commands.
 */
function fakeIo({ argv = [], env = {}, diff = '', overrides = {} } = {}) {
  const calls = [];
  const table = {
    'cargo metadata --no-deps --format-version 1': { status: 0, stdout: METADATA },
    'git merge-base origin/main HEAD': { status: 0, stdout: `${BASE_SHA}\n` },
    'git rev-parse HEAD': { status: 0, stdout: `${HEAD_SHA}\n` },
    'git ls-files --others --exclude-standard': { status: 0, stdout: '' },
    ...overrides,
  };
  const run = (cmd, args) => {
    const key = [cmd, ...args].join(' ');
    calls.push(key);
    if (table[key]) return table[key];
    if (key.startsWith('git rev-parse --verify')) return { status: 0, stdout: BASE_SHA };
    if (key.startsWith('git diff --name-only')) return { status: 0, stdout: diff };
    return { status: 1, stdout: '' };
  };
  const readFile = (file) => {
    if (!(file in FILES)) throw new Error(`ENOENT ${file}`);
    return FILES[file];
  };
  return { io: { run, readFile, listDirs: (dir) => DIRS[dir] ?? [], env, argv }, calls };
}

test('default BASE is merge-base origin/main HEAD; BASE env and --base override it', () => {
  const byDefault = fakeIo({ diff: 'docs/a.md' });
  resolveAffected(byDefault.io);
  assert.ok(byDefault.calls.includes(`git diff --name-only ${BASE_SHA}`));
  const byEnv = fakeIo({ env: { BASE: 'envref' }, argv: [] });
  resolveAffected(byEnv.io);
  assert.ok(byEnv.calls.includes('git diff --name-only envref'));
  assert.ok(!byEnv.calls.includes('git merge-base origin/main HEAD'));
  const byArg = fakeIo({ env: { BASE: 'envref' }, argv: ['--base', 'argref'] });
  resolveAffected(byArg.io);
  assert.ok(byArg.calls.includes('git diff --name-only argref'));
});

test('real I/O wiring: pnpm graph from workspace globs and cargo metadata path deps', () => {
  const { io } = fakeIo({ diff: 'crates/service-kit/src/lib.rs\npackages/lib/src/a.ts' });
  const result = resolveAffected(io);
  assert.deepEqual(result.pnpm, ['@magnet/api', '@magnet/lib']);
  assert.deepEqual(result.cargo, ['policy-guard', 'service-kit']);
  assert.equal(result.reason, '2 files changed since abc1234');
});

test('pnpm reverse closure is transitive', () => {
  const result = computeAffected({ changed: ['packages/guard-proto/src/x.ts'], ...GRAPHS });
  assert.deepEqual(result.pnpm, ['@magnet/api', '@magnet/guard-proto', '@magnet/lib']);
  assert.deepEqual(result.cargo, []);
});

test('cargo reverse closure is transitive', () => {
  const result = computeAffected({ changed: ['crates/guard-proto/build.rs'], ...GRAPHS });
  assert.deepEqual(result.cargo, ['guard-proto', 'policy-guard', 'service-kit']);
  assert.deepEqual(result.pnpm, []);
});

test('a dir with both manifests maps to both its package and its crate', () => {
  const pnpmGraph = [...PNPM_GRAPH, { name: '@magnet/pg', dir: 'services/policy-guard', deps: [] }];
  const result = computeAffected({
    changed: ['services/policy-guard/src/main.rs'],
    pnpmGraph,
    cargoGraph: CARGO_GRAPH,
  });
  assert.deepEqual(result.pnpm, ['@magnet/pg']);
  assert.deepEqual(result.cargo, ['policy-guard']);
});

test('a proto change hits both guard-proto packages and their dependents', () => {
  const result = computeAffected({ changed: ['proto/guard/v1/executor.proto'], ...GRAPHS });
  assert.deepEqual(result.pnpm, ['@magnet/api', '@magnet/guard-proto', '@magnet/lib']);
  assert.deepEqual(result.cargo, ['guard-proto', 'policy-guard', 'service-kit']);
  assert.equal(result.full, false);
});

test('deploy flag follows deploy/ and docker-compose.yml, and seeds @magnet/infra', () => {
  const deployFile = computeAffected({ changed: ['deploy/x.yaml'], ...GRAPHS });
  assert.equal(deployFile.deploy, true);
  assert.deepEqual(deployFile.pnpm, ['@magnet/infra']);
  const compose = computeAffected({ changed: ['docker-compose.yml'], ...GRAPHS });
  assert.equal(compose.deploy, true);
  assert.deepEqual(compose.pnpm, ['@magnet/infra']);
  const workflow = computeAffected({ changed: ['.github/workflows/infra.yml'], ...GRAPHS });
  assert.equal(workflow.full, false);
  assert.deepEqual(workflow.pnpm, ['@magnet/infra']);
  const envExample = computeAffected({ changed: ['.env.example'], ...GRAPHS });
  assert.equal(envExample.full, false);
  assert.deepEqual(envExample.pnpm, ['@magnet/infra']);
  assert.equal(computeAffected({ changed: ['apps/web/a.ts'], ...GRAPHS }).deploy, false);
});

test('integration flag follows the CI path pattern', () => {
  assert.equal(
    computeAffected({ changed: ['crates/call-shape/a.rs'], ...GRAPHS }).integration,
    true,
  );
  assert.equal(computeAffected({ changed: ['apps/web/a.ts'], ...GRAPHS }).integration, false);
});

test('a docs-only change yields empty sets and all flags false', () => {
  const result = computeAffected({ changed: ['docs/a.txt', 'README.md'], ...GRAPHS });
  assert.deepEqual(
    { ...result, reason: '' },
    { full: false, pnpm: [], cargo: [], integration: false, deploy: false, reason: '' },
  );
});

test('a trigger path forces a full run naming it', () => {
  const result = computeAffected({ changed: ['apps/web/a.ts', 'pnpm-lock.yaml'], ...GRAPHS });
  assert.deepEqual(result, {
    full: true,
    pnpm: ALL_PNPM,
    cargo: ALL_CARGO,
    integration: true,
    deploy: true,
    reason: 'trigger path changed: pnpm-lock.yaml',
  });
});

test('an unknown path forces a full run naming it', () => {
  const result = computeAffected({ changed: ['weird/file.txt'], ...GRAPHS });
  assert.equal(result.full, true);
  assert.equal(result.reason, 'unknown path changed: weird/file.txt');
});

test('a git failure forces a full run', () => {
  const { io } = fakeIo({
    overrides: { 'git merge-base origin/main HEAD': { status: 128, stdout: '' } },
  });
  const result = resolveAffected(io);
  assert.equal(result.full, true);
  assert.match(result.reason, /git merge-base origin\/main HEAD failed with status 128/);
});

test('a cargo failure forces a full run', () => {
  const { io } = fakeIo({
    overrides: { 'cargo metadata --no-deps --format-version 1': { status: 101, stdout: '' } },
  });
  const result = resolveAffected(io);
  assert.equal(result.full, true);
  assert.match(result.reason, /cargo metadata .* failed with status 101/);
});

test('BASE equal to HEAD with no changes forces a full run', () => {
  const { io } = fakeIo({ overrides: { 'git rev-parse HEAD': { status: 0, stdout: BASE_SHA } } });
  const result = resolveAffected(io);
  assert.equal(result.full, true);
  assert.match(result.reason, /is HEAD/);
});

test('--pnpm-flags and --cargo-flags format full, some and none', () => {
  const full = computeAffected({ changed: ['Cargo.lock'], ...GRAPHS });
  const some = computeAffected({
    changed: ['packages/lib/a.ts', 'crates/call-shape/a.rs'],
    ...GRAPHS,
  });
  const none = computeAffected({ changed: ['docs/a.md'], ...GRAPHS });
  assert.equal(formatPnpmFlags(full), '-r');
  assert.equal(formatCargoFlags(full), '--workspace');
  assert.equal(formatPnpmFlags(some), '--filter @magnet/api --filter @magnet/lib');
  assert.equal(formatCargoFlags(some), '-p call-shape');
  assert.equal(formatPnpmFlags(none), '');
  assert.equal(formatCargoFlags(none), '');
});
