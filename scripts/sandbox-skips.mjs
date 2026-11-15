/**
 * Socket-sandbox handling for the local unit run. Some sandboxes refuse bind(2) on unix sockets
 * and loopback TCP; the Rust tests that bind them then fail for the environment, not the code.
 * Outside CI, when a probe bind is refused, those tests are skipped with a loud warning. With CI
 * set, or when the probe succeeds, nothing is ever skipped.
 */
/* global process */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** cargo `--skip` filters (substring match on the test path) of socket-binding computer-runtime tests. */
export const SOCKET_TEST_SKIPS = [
  'desktop::dial',
  'driver::firecracker',
  'api::auth::tests::shared_computer',
];
/** Socket-binding suites this runner cannot skip by name; named in the warning only. */
export const UNSKIPPABLE_NOTE =
  'not skipped (no clean mechanism, may fail): services/agent-worker spire-svids.test.ts and ' +
  'computer-runtime tests/*.rs integration tests that serve gRPC on 127.0.0.1';

/**
 * Decide whether to skip the socket-binding tests.
 * @param {NodeJS.ProcessEnv} env - environment; a non-empty CI disables skipping.
 * @param {{refused: boolean}} probe - whether binding a socket was refused (EPERM/EACCES).
 * @returns {string[]} cargo `--skip` filters, empty when nothing is skipped.
 */
export function socketSkips(env, probe) {
  if (env.CI) return [];
  return probe.refused ? SOCKET_TEST_SKIPS : [];
}

/**
 * Cargo arguments for the skips: `-- --skip a --skip b`, or none.
 * @param {string[]} skips - filters from socketSkips.
 * @returns {string[]} arguments to append to `cargo test`.
 */
export function skipArgs(skips) {
  return skips.length > 0 ? ['--', ...skips.flatMap((name) => ['--skip', name])] : [];
}

/**
 * Loud warning naming exactly what was skipped.
 * @param {string[]} skips - filters from socketSkips.
 * @returns {string} warning text.
 */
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

/**
 * Try to bind a listener.
 * @param {string | {port: number, host: string}} target - socket path, or TCP port and host.
 * @returns {Promise<boolean>} true when the bind failed with EPERM or EACCES.
 */
function bindRefused(target) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', (error) => resolve(['EPERM', 'EACCES'].includes(error.code)));
    server.listen(target, () => server.close(() => resolve(false)));
  });
}

/**
 * Probe-bind a unix socket (temp path) and a 127.0.0.1 TCP port (port 0).
 * @returns {Promise<{refused: boolean}>} refused when either bind is refused.
 */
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

/**
 * Skips for this run: probes only when CI is unset, prints the warning when skipping.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {Promise<string[]>} cargo `--skip` filters.
 */
export async function resolveSocketSkips(env = process.env) {
  const skips = env.CI ? [] : socketSkips(env, await probeSockets());
  if (skips.length > 0) process.stderr.write(skipWarning(skips));
  return skips;
}
