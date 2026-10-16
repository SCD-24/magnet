/**
 * Process runner for `pnpm dev:all`: starts every service in its own process group, prefixes and
 * colors its output, and shuts the groups down on SIGINT/SIGTERM/SIGHUP (SIGTERM, then SIGKILL
 * after a grace period; a second SIGTERM/SIGHUP kills immediately, a repeated Ctrl+C is ignored).
 */
import { spawn } from 'node:child_process';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { createLinePrefixer } from './dev-all-services.mjs';

export const KILL_GRACE_MS = 5000;
const EXIT_OK = 0;
const EXIT_FAIL = 1;
const RESET = '\u001b[0m';
const PALETTE = [
  '\u001b[36m', // cyan
  '\u001b[33m', // yellow
  '\u001b[35m', // magenta
  '\u001b[32m', // green
  '\u001b[34m', // blue
  '\u001b[91m', // bright red
];
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
/** Width of the `[` and `]` around a service name in its log label. */
const BRACKET_CHARS = 2;

/**
 * Build the padded, optionally colored `[name]` label.
 * @param {string} name - service name.
 * @param {number} width - longest service name length.
 * @param {number} index - service index (selects the color).
 * @returns {string} label.
 */
function makeLabel(name, width, index) {
  const text = `[${name}]`.padEnd(width + BRACKET_CHARS);
  const colors = process.stdout.isTTY && !process.env.NO_COLOR;
  return colors ? `${PALETTE[index % PALETTE.length]}${text}${RESET}` : text;
}

/**
 * Environment for a service: the parent's, minus the migrator DSN unless the service maps its own
 * (Compose containers never inherit the host shell, so a stray DATABASE_URL must not leak in).
 * @param {Record<string, string>} mapped - the service's mapped variables.
 * @returns {Record<string, string | undefined>} child environment.
 */
function childEnv(mapped) {
  const inherited = { ...process.env };
  delete inherited.DATABASE_URL;
  return { ...inherited, ...mapped };
}

/**
 * Send a signal to the process group of every live child.
 * @param {object} state - runner state.
 * @param {NodeJS.Signals} signal - signal to send.
 * @returns {void}
 */
function killGroups(state, signal) {
  for (const [name, child] of state.children) {
    if (!state.alive.has(name) || child.pid === undefined) continue;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // ESRCH: the group is already gone.
    }
  }
}

/**
 * Record a child's end; exit once every child has ended.
 * @param {object} state - runner state.
 * @param {object} end - what happened.
 * @param {string} end.name - service name.
 * @param {{ push(chunk: string): void, flush(): void }[]} end.sinks - the child's prefixers.
 * @param {string} end.message - log line.
 * @param {boolean} end.ok - whether the end counts as success.
 * @returns {void}
 */
function finish(state, { name, sinks, message, ok }) {
  if (!state.alive.delete(name)) return;
  sinks.forEach((sink) => sink.flush());
  sinks[0].push(`${message}\n`);
  sinks[0].flush();
  if (!ok && !state.stopping) state.failed = true;
  if (state.alive.size > 0) return;
  clearTimeout(state.timer);
  process.exit(state.failed ? EXIT_FAIL : EXIT_OK);
}

/**
 * Describe how a child ended.
 * @param {number | null} code - exit code.
 * @param {string | null} signal - terminating signal.
 * @returns {string} log line.
 */
function describeExit(code, signal) {
  return signal ? `exited with signal ${signal}` : `exited with code ${code}`;
}

/**
 * Start one service and wire its output and lifecycle.
 * @param {object} state - runner state.
 * @param {object} spec - service spec.
 * @param {string} label - output label.
 * @returns {void}
 */
function launch(state, spec, label) {
  const write = (line) => process.stdout.write(`${line}\n`);
  const sinks = [createLinePrefixer(label, write), createLinePrefixer(label, write)];
  const child = spawn(spec.command, spec.args, {
    cwd: state.root,
    env: childEnv(spec.env),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.children.set(spec.name, child);
  state.alive.add(spec.name);
  child.stdout.on('data', (chunk) => sinks[0].push(String(chunk)));
  child.stderr.on('data', (chunk) => sinks[1].push(String(chunk)));
  const end = (message, ok) => finish(state, { name: spec.name, sinks, message, ok });
  child.on('error', (err) => end(`failed to start: ${err.message}`, false));
  child.on('close', (code, signal) => end(describeExit(code, signal), code === 0));
}

/**
 * Handle a shutdown signal: SIGTERM the groups, SIGKILL after the grace period. While stopping,
 * a repeated SIGINT is ignored (services keep the full grace period); other signals SIGKILL now.
 * @param {object} state - runner state.
 * @param {NodeJS.Signals} signal - the received signal.
 * @returns {void}
 */
function shutdown(state, signal) {
  if (state.stopping) {
    if (signal !== 'SIGINT') killGroups(state, 'SIGKILL');
    return;
  }
  state.stopping = true;
  process.stdout.write('Stopping all services...\n');
  killGroups(state, 'SIGTERM');
  state.timer = setTimeout(() => {
    killGroups(state, 'SIGKILL');
    process.exit(EXIT_OK);
  }, KILL_GRACE_MS);
}

/**
 * Start every service and manage them until all exit or a shutdown signal arrives.
 * @param {{ name: string, command: string, args: string[], env: Record<string, string> }[]} specs
 *   services to run.
 * @param {string} root - working directory for every service.
 * @returns {void}
 */
export function runServices(specs, root) {
  const width = Math.max(...specs.map((spec) => spec.name.length));
  const state = {
    root,
    children: new Map(),
    alive: new Set(),
    stopping: false,
    failed: false,
    timer: undefined,
  };
  for (const signal of SIGNALS) process.on(signal, () => shutdown(state, signal));
  process.on('exit', () => killGroups(state, 'SIGKILL'));
  specs.forEach((spec, index) => launch(state, spec, makeLabel(spec.name, width, index)));
}
