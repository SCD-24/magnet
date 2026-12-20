import { spawn } from 'node:child_process';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { createLinePrefixer } from './dev-all-services.mjs';

export const KILL_GRACE_MS = 5000;
const EXIT_OK = 0;
const EXIT_FAIL = 1;
const RESET = '\u001b[0m';
const PALETTE = [
  '\u001b[36m',
  '\u001b[33m',
  '\u001b[35m',
  '\u001b[32m',
  '\u001b[34m',
  '\u001b[91m',
];
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const BRACKET_CHARS = 2;

function makeLabel(name, width, index) {
  const text = `[${name}]`.padEnd(width + BRACKET_CHARS);
  const colors = process.stdout.isTTY && !process.env.NO_COLOR;
  return colors ? `${PALETTE[index % PALETTE.length]}${text}${RESET}` : text;
}

function childEnv(mapped) {
  const inherited = { ...process.env };
  delete inherited.DATABASE_URL;
  return { ...inherited, ...mapped };
}

function killGroups(state, signal) {
  for (const [name, child] of state.children) {
    if (!state.alive.has(name) || child.pid === undefined) continue;
    try {
      process.kill(-child.pid, signal);
    } catch {}
  }
}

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

function describeExit(code, signal) {
  return signal ? `exited with signal ${signal}` : `exited with code ${code}`;
}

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
