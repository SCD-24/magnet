/* global process */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SOCKET_TEST_SKIPS = [
  'desktop::dial',
  'driver::firecracker',
  'api::auth::tests::shared_computer',
];
export const UNSKIPPABLE_NOTE =
  'not skipped (no clean mechanism, may fail): services/agent-worker spire-svids.test.ts and ' +
  'computer-runtime tests/integration, tests/guard_chain.rs and tests/guard_chain_race.rs (gRPC on 127.0.0.1)';

export function socketSkips(env, probe) {
  if (env.CI) return [];
  return probe.refused ? SOCKET_TEST_SKIPS : [];
}

export function skipArgs(skips) {
  return skips.length > 0 ? ['--', ...skips.flatMap((name) => ['--skip', name])] : [];
}

export function skipWarning(skips) {
  const bar = '!'.repeat(72);
  return [
    bar,
    'WARNING: this sandbox refuses unix/loopback socket binds (EPERM/EACCES).',
    `SKIPPED cargo tests matching: ${skips.join(', ')}`,
    UNSKIPPABLE_NOTE,
    'These tests were NOT run. CI (CI=1) never skips them.',
    bar,
    '',
  ].join('\n');
}

function bindRefused(target) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', (error) => resolve(['EPERM', 'EACCES'].includes(error.code)));
    server.listen(target, () => server.close(() => resolve(false)));
  });
}

export async function probeSockets() {
  const dir = mkdtempSync(join(tmpdir(), 'sock-probe-'));
  try {
    const unix = await bindRefused(join(dir, 'p.sock'));
    const tcp = await bindRefused({ port: 0, host: '127.0.0.1' });
    return { refused: unix || tcp };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function resolveSocketSkips(env = process.env) {
  const skips = env.CI ? [] : socketSkips(env, await probeSockets());
  if (skips.length > 0) process.stderr.write(skipWarning(skips));
  return skips;
}
