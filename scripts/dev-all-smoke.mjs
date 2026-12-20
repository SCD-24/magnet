#!/usr/bin/env node
import { spawn } from 'node:child_process';
import console from 'node:console';
import { createWriteStream, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { KILL_GRACE_MS } from './dev-all-run.mjs';
import { checkNovncModule, healthTargets, probeOnce } from './dev-all-smoke-targets.mjs';

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const POLL_INTERVAL_MS = 2000;
const PROBE_TIMEOUT_MS = 3000;
const DEFAULT_TIMEOUT_MS = 600000;
const KILL_MARGIN_MS = 2000;
const HTTP_OK = 200;
const WEB_APP_TARGET = 'web-app';
const WEB_APP_VITE_CACHE = 'apps/web-app/node_modules/.vite';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = Object.freeze({
  command: 'pnpm',
  args: ['dev:all'],
  cwd: root,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  intervalMs: POLL_INTERVAL_MS,
  probeTimeoutMs: PROBE_TIMEOUT_MS,
  killGraceMs: KILL_GRACE_MS,
  logPath: resolve(root, 'dev-all-smoke.log'),
  out: process.stdout,
  fetchImpl: globalThis.fetch,
});

function describeEnd(state) {
  if (state.error) return `failed to start: ${state.error.message}`;
  return state.signal ? `signal ${state.signal}` : `exit code ${state.code}`;
}

function startChild(cfg) {
  const log = createWriteStream(cfg.logPath);
  const emit = (line) => {
    cfg.out.write(`${line}\n`);
    log.write(`${line}\n`);
  };
  const child = spawn(cfg.command, cfg.args, {
    cwd: cfg.cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { ended: false, code: null, signal: null };
  const tee = (chunk) => {
    cfg.out.write(chunk);
    log.write(chunk);
  };
  child.stdout.on('data', tee);
  child.stderr.on('data', tee);
  state.exited = new Promise((done) => {
    child.on('error', (error) => done(Object.assign(state, { ended: true, error })));
    child.on('close', (code, signal) => done(Object.assign(state, { ended: true, code, signal })));
  });
  return { child, state, emit, log };
}

function signalGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {}
}

async function stopGroup(child, state, waitMs) {
  signalGroup(child, 'SIGINT');
  if (!state.ended) await Promise.race([state.exited, sleep(waitMs)]);
  signalGroup(child, 'SIGKILL');
}

async function pollRound(pending, last, ctx) {
  const statuses = await Promise.all(
    pending.map((target) => probeOnce(target.url, ctx.probeTimeoutMs, ctx.fetchImpl)),
  );
  return pending.filter((target, index) => {
    last.set(target.name, statuses[index]);
    if (statuses[index] !== HTTP_OK) return true;
    ctx.emit(`ok ${target.name} ${new URL(target.url).pathname} -> ${HTTP_OK}`);
    return false;
  });
}

async function waitHealthy(targets, state, ctx) {
  const last = new Map(targets.map((target) => [target.name, 0]));
  const deadline = Date.now() + ctx.timeoutMs;
  let pending = [...targets];
  while (pending.length > 0) {
    if (state.ended) return { ok: false, reason: 'exit', pending, last };
    if (Date.now() >= deadline) return { ok: false, reason: 'timeout', pending, last };
    pending = await pollRound(pending, last, ctx);
    if (pending.length > 0) await sleep(ctx.intervalMs);
  }
  const reason = state.ended ? 'exit' : 'healthy';
  return { ok: reason === 'healthy', reason, pending, last };
}

function report(result, run) {
  if (result.reason === 'healthy') return run.emit('dev:all smoke: every service is healthy');
  if (result.reason === 'exit') {
    run.emit(`::error::dev:all exited early (${describeEnd(run.state)})`);
  }
  for (const { name, url } of result.pending) {
    run.emit(`::error::${name} ${new URL(url).pathname} -> ${result.last.get(name)}`);
  }
}

async function verifyNovnc(webApp, run, ctx) {
  const origin = new URL(webApp.url).origin;
  const module = await checkNovncModule(origin, ctx.probeTimeoutMs, ctx.fetchImpl);
  const status = await probeOnce(webApp.url, ctx.probeTimeoutMs, ctx.fetchImpl);
  const alive = !run.state.ended && status === HTTP_OK;
  const ok = module.ok && alive;
  ctx.emit(
    ok
      ? `ok ${WEB_APP_TARGET} noVNC module ${module.detail}; dev server still up`
      : `::error::${WEB_APP_TARGET} noVNC module ${module.detail}; dev server up=${alive}`,
  );
  return ok;
}

function killOnSignal(stop) {
  const handler = () => {
    stop();
    process.exit(EXIT_FAIL);
  };
  for (const signal of SIGNALS) process.on(signal, handler);
  return () => SIGNALS.forEach((signal) => process.off(signal, handler));
}

export async function runSmoke(options) {
  const cfg = { ...DEFAULTS, ...options };
  const targets = cfg.targets ?? healthTargets(cfg.manifest);
  const webApp = targets.find((target) => target.name === WEB_APP_TARGET);
  if (webApp) rmSync(resolve(cfg.cwd, WEB_APP_VITE_CACHE), { recursive: true, force: true });
  const run = startChild(cfg);
  const release = killOnSignal(() => signalGroup(run.child, 'SIGKILL'));
  try {
    const result = await waitHealthy(targets, run.state, { ...cfg, emit: run.emit });
    report(result, run);
    if (!result.ok) return EXIT_FAIL;
    const novncOk = !webApp || (await verifyNovnc(webApp, run, { ...cfg, emit: run.emit }));
    return novncOk ? EXIT_OK : EXIT_FAIL;
  } finally {
    release();
    await stopGroup(run.child, run.state, cfg.killGraceMs + KILL_MARGIN_MS);
    await new Promise((done) => run.log.end(done));
  }
}

async function main() {
  const manifest = parse(readFileSync(resolve(root, 'deploy/services.yaml'), 'utf8'));
  const timeout = Number(process.env.SMOKE_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const logPath = process.env.SMOKE_LOG || DEFAULTS.logPath;
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  process.exit(await runSmoke({ manifest, timeoutMs, logPath }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(EXIT_FAIL);
  });
}
