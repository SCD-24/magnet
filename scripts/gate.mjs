#!/usr/bin/env node
/**
 * Local merge gate: runs the whole gate in a fixed order, fails fast, writes a result tied to the
 * commit (test-results/gate/<sha>.json and latest.json) and renders a SHA-bound block for the PR body.
 * Usage: pnpm gate [--pr <n>] [--allow-dirty]   (see docs/conventions/merge-gate.md)
 * Every subprocess, git and gh call goes through an injectable runner.
 */
import console from 'node:console';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { resolveAffectedHere } from './affected.mjs';
import { parseCargoCounts, summarizeDir } from './assert-no-skipped-tests.mjs';
import { renderBlock, spliceBlock, oneLine } from './gate-block.mjs';
import { LINT_STEPS } from './lint.mjs';
import { preferRustup } from './rustup-path.mjs';

export {
  MARKER_END,
  MARKER_START,
  blockData,
  parseBlock,
  renderBlock,
  spliceBlock,
} from './gate-block.mjs';
export const SCHEMA = 1;
const SHORT_SHA = 7;
const ARGS_OFFSET = 2;
const FAIL_EXIT = 1;
/** Service variables cleared for the unit `test` step (undefined removes the variable). */
const UNIT_ENV_CLEARED = {
  DATABASE_URL: undefined,
  TEMPORAL_TEST_SERVER: undefined,
  SHARED_FILES_S3_ENDPOINT: undefined,
  SHARED_FILES_S3_ACCESS_KEY: undefined,
  SHARED_FILES_S3_SECRET_KEY: undefined,
  MINIO_ROOT_USER: undefined,
  MINIO_ROOT_PASSWORD: undefined,
  POLICY_GUARD_DB_PASSWORD: undefined,
  MINIO_PLATFORM_API_PASSWORD: undefined,
  MINIO_AGENT_WORKER_PASSWORD: undefined,
  MINIO_COMPUTER_RUNTIME_PASSWORD: undefined,
  MINIO_MEMORY_ENGINE_PASSWORD: undefined,
  MINIO_MC_IMAGE: undefined,
  REQUIRE_INTEGRATION_SERVICES: undefined,
  VITEST_SUITE: 'unit',
};
const USAGE_EXIT = 2;
/** Branch whose gate always runs everything. */
const MAIN_BRANCH = 'main';
const DEPLOY_PATHS = ['deploy/', 'docker-compose.yml', 'scripts/gen-deploy.mjs'];

/** Environment the gate needs, with the README "Integration tests" fix for each. */
export const REQUIRED_ENV = [
  [
    'DATABASE_URL',
    'postgres://magnet:$MAGNET_DB_PASSWORD@localhost:5432/magnet (pnpm infra:up first)',
  ],
  ['POLICY_GUARD_DB_PASSWORD', 'password of the magnet_policy_guard login (from .env)'],
  [
    'SHARED_FILES_S3_ENDPOINT',
    'MinIO endpoint holding the magnet-shared bucket (set -a; . ./.env; set +a)',
  ],
  ['SHARED_FILES_S3_ACCESS_KEY', 'MinIO access key (from .env)'],
  ['SHARED_FILES_S3_SECRET_KEY', 'MinIO secret key (from .env)'],
  ['MINIO_ROOT_USER', 'MinIO root user the scoped-user test provisions with (from .env)'],
  ['MINIO_ROOT_PASSWORD', 'MinIO root password (from .env)'],
  ['MINIO_PLATFORM_API_PASSWORD', 'password of the magnet-platform-api MinIO user (from .env)'],
  ['MINIO_AGENT_WORKER_PASSWORD', 'password of the magnet-agent-worker MinIO user (from .env)'],
  [
    'MINIO_COMPUTER_RUNTIME_PASSWORD',
    'password of the magnet-computer-runtime MinIO user (from .env)',
  ],
  [
    'MINIO_MEMORY_ENGINE_PASSWORD',
    'password of the magnet-memory-engine object-store user (from .env)',
  ],
  [
    'MINIO_MC_IMAGE',
    'image holding mc that re-runs infra/minio/bootstrap-buckets.sh, e.g. the pinned docker.io/pgsty/silo image of docker-compose.yml',
  ],
  [
    'TEMPORAL_TEST_SERVER',
    'set it explicitly, e.g. TEMPORAL_TEST_SERVER=1; the gate does not use the silent default',
  ],
];
/**
 * Tools that must be on PATH. buf is not listed: `pnpm install` provides it through the
 * `@bufbuild/buf` devDependency of packages/guard-proto, and `lint:buf` runs it from there.
 */
export const REQUIRED_TOOLS = [['cargo', 'install the Rust toolchain (rustup)']];

const zeroCounts = () => ({
  unit: { passed: 0, skipped: 0, failed: 0 },
  integration: { passed: 0, skipped: 0, failed: 0 },
  cargo: { passed: 0, ignored: 0, failed: 0 },
});

/**
 * Real runner: spawn a command, capture stdout/stderr and optionally echo them.
 * @param {string} cmd - executable.
 * @param {string[]} args - arguments.
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, tee?: boolean}} [opts] - options.
 * @returns {Promise<{status: number | null, stdout: string, stderr: string}>} result.
 */
export function execRunner(cmd, args, opts = {}) {
  return new Promise((done) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (opts.tee) process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (opts.tee) process.stderr.write(chunk);
    });
    child.on('error', (err) => done({ status: null, stdout, stderr: `${stderr}${String(err)}` }));
    child.on('close', (code) => done({ status: code, stdout, stderr }));
  });
}

/**
 * Parse the CLI arguments.
 * @param {string[]} argv - arguments after the script name.
 * @returns {{pr?: string, allowDirty: boolean, error?: string}} options or a usage error.
 */
export function parseArgs(argv) {
  const out = { allowDirty: false };
  const args = argv.filter((a) => a !== '--');
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--allow-dirty') out.allowDirty = true;
    else if (arg === '--pr') out.pr = args[(i += 1)];
    else if (arg.startsWith('--pr=')) out.pr = arg.slice('--pr='.length);
    else return { ...out, error: `unknown argument ${arg}` };
  }
  if ('pr' in out && !/^\d+$/.test(out.pr ?? '')) {
    return { ...out, error: '--pr needs a pull request number' };
  }
  return out;
}

/**
 * Check the environment and tools. Names every missing item in one message.
 * @param {NodeJS.ProcessEnv} env - environment to check.
 * @param {(cmd: string, args: string[]) => Promise<{status: number | null, stdout: string}>} probe - runs a tool.
 * @returns {Promise<{missing: string[], message: string, cargo: string}>} result; message is empty when nothing is missing.
 */
export async function preflight(env, probe) {
  const lines = REQUIRED_ENV.filter(([name]) => !env[name]).map(([n, hint]) => `${n}: ${hint}`);
  let cargo = 'unknown';
  for (const [tool, hint] of REQUIRED_TOOLS) {
    const res = await probe(tool, ['--version']);
    if (res.status !== 0) lines.push(`${tool}: not on PATH - ${hint}`);
    else if (tool === 'cargo') cargo = res.stdout.trim();
  }
  const message =
    lines.length === 0
      ? ''
      : `gate: preflight failed, missing:\n${lines.map((l) => `  - ${l}`).join('\n')}\nSee README "Integration tests" for the setup.`;
  return { missing: lines, message, cargo };
}

/**
 * Whether a changed-file list touches the deploy manifests.
 * @param {string[]} files - repo-relative changed paths.
 * @returns {boolean} true when deploy:check applies.
 */
export function touchesDeploy(files) {
  return files.some((f) => DEPLOY_PATHS.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
}

/**
 * Read the PR head and body through gh.
 * @param {object} d - gate dependencies.
 * @param {string} pr - PR number.
 * @returns {Promise<{headRefOid: string, body: string}>} PR head and body.
 */
async function fetchPr(d, pr) {
  const res = await d.runner('gh', ['pr', 'view', pr, '--json', 'headRefOid,body'], {
    cwd: d.root,
  });
  if (res.status !== 0) throw new Error(`gh pr view ${pr} failed: ${oneLine(res.stderr ?? '')}`);
  return JSON.parse(res.stdout);
}

/**
 * Describe why a PR head does not match the commit the gate ran on.
 * @param {string} pr - PR number.
 * @param {string} head - PR head sha.
 * @param {string} sha - HEAD sha.
 * @returns {string | undefined} refusal message, or undefined when they match.
 */
function headMismatch(pr, head, sha) {
  if (head === sha) return undefined;
  return `gate: PR #${pr} head ${head.slice(0, SHORT_SHA)} differs from HEAD ${sha.slice(0, SHORT_SHA)}; push your commits (or check out the PR head) and rerun pnpm gate --pr ${pr}`;
}

/**
 * Splice the block into the PR body with gh, after re-checking the PR head.
 * @param {object} d - gate dependencies.
 * @param {string} pr - PR number.
 * @param {object} result - finished, clean gate result.
 * @returns {Promise<number>} exit code.
 */
async function updatePr(d, pr, result) {
  const view = await fetchPr(d, pr);
  const mismatch = headMismatch(pr, view.headRefOid, result.sha);
  if (mismatch) {
    d.err(mismatch);
    return FAIL_EXIT;
  }
  const body = spliceBlock(view.body ?? '', renderBlock(result));
  if (body === (view.body ?? '')) {
    d.log(`gate: PR #${pr} already carries this block`);
    return 0;
  }
  const dir = mkdtempSync(join(tmpdir(), 'magnet-gate-'));
  try {
    const file = join(dir, 'body.md');
    writeFileSync(file, body);
    const res = await d.runner('gh', ['pr', 'edit', pr, '--body-file', file], { cwd: d.root });
    if (res.status !== 0) {
      d.err(`gate: gh pr edit failed: ${oneLine(res.stderr ?? '')}`);
      return FAIL_EXIT;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  d.log(`gate: updated the gate block of PR #${pr}`);
  return 0;
}

/**
 * Read the current commit, branch, merge-base, dirtiness and changed files through git.
 * @param {object} d - gate dependencies.
 * @returns {Promise<{sha: string, branch: string, baseSha: string | null, dirty: boolean, changed: string[] | null}>} git state.
 */
async function gitInfo(d) {
  const git = async (args) => d.runner('git', args, { cwd: d.root });
  const sha = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  const base = await git(['merge-base', 'origin/main', 'HEAD']);
  const baseSha = base.status === 0 ? base.stdout.trim() : null;
  const diff = baseSha ? await git(['diff', '--name-only', baseSha, 'HEAD']) : undefined;
  const changed = diff?.status === 0 ? diff.stdout.split('\n').filter(Boolean) : null;
  const dirty = (await git(['status', '--porcelain'])).stdout.trim() !== '';
  return { sha, branch, baseSha, dirty, changed };
}

/**
 * Count one directory of Vitest reports, zeros when it holds none.
 * @param {string} dir - report directory.
 * @returns {{passed: number, skipped: number, failed: number}} counts.
 */
function vitestCounts(dir) {
  try {
    const { passed, skipped, failed } = summarizeDir(dir);
    return { passed, skipped, failed };
  } catch {
    return { passed: 0, skipped: 0, failed: 0 };
  }
}

/**
 * Check the collected counts for skipped, ignored, failed or missing tests.
 * @param {ReturnType<typeof zeroCounts>} tests - counts collected so far.
 * @param {{unit: boolean, integration: boolean}} required - suites that must report at least one
 *   test. An affected run may legitimately report none (no Vitest package affected).
 * @returns {string} problems joined, empty when there are none.
 */
function skippedProblems(tests, required) {
  const problems = [];
  for (const k of ['unit', 'integration']) {
    const { passed, skipped, failed } = tests[k];
    if (required[k] && passed + skipped + failed === 0)
      problems.push(`${k}: no tests were reported`);
    if (skipped + failed > 0) problems.push(`${k}: ${skipped} skipped, ${failed} failed`);
  }
  const { ignored, failed } = tests.cargo;
  if (ignored + failed > 0) problems.push(`cargo: ${ignored} ignored, ${failed} failed`);
  return problems.join('; ');
}

/**
 * Decide what the gate tests: everything on main (or when no merge-base is known), otherwise what
 * scripts/affected.mjs says the branch affects - which is itself everything on a trigger path, an
 * unknown path or a git / cargo failure.
 * @param {object} d - gate dependencies.
 * @param {{branch: string, baseSha: string | null}} git - git state.
 * @returns {object} affected set: full, pnpm, cargo, integration, deploy, reason.
 */
function resolveScope(d, git) {
  if (git.branch === MAIN_BRANCH)
    return { ...d.affected(['--full']), reason: `on ${MAIN_BRANCH}: full run` };
  if (!git.baseSha) return { ...d.affected(['--full']), reason: 'no merge-base: full run' };
  return d.affected(['--base', git.baseSha]);
}

/**
 * Build the fixed step list after the preflight.
 * @param {object} git - result of gitInfo.
 * @param {{unit: string, integration: string}} dirs - Vitest report directories.
 * @param {ReturnType<typeof zeroCounts>} tests - counts, filled in by the test steps.
 * @param {{full: boolean, integration: boolean}} scope - affected set from resolveScope.
 * @returns {object[]} step specs.
 */
function planSteps(git, dirs, tests, scope) {
  const collect = (key, dir) => (res) => {
    tests[key] = vitestCounts(dir);
    const c = parseCargoCounts(res.stdout);
    for (const k of Object.keys(c)) tests.cargo[k] += c[k];
  };
  const deploy = git.changed === null || touchesDeploy(git.changed);
  const base = git.baseSha ? git.baseSha.slice(0, SHORT_SHA) : 'unknown';
  return [
    { name: 'install', cmd: 'pnpm', args: ['install', '--frozen-lockfile'] },
    ...LINT_STEPS.map((s) => ({ name: `lint:${s.name}`, cmd: s.cmd, args: s.args })),
    { name: 'typecheck', cmd: 'pnpm', args: ['typecheck'] },
    // The `test:integration` suites reach the base DATABASE_URL, so a fresh database must be
    // migrated before them (idempotent: applied migrations are skipped).
    { name: 'db:migrate', cmd: 'pnpm', args: ['db:migrate'] },
    {
      name: 'test',
      cmd: 'pnpm',
      args: scope.full ? ['test'] : ['test', '--affected'],
      env: { VITEST_REPORT_DIR: dirs.unit, ...UNIT_ENV_CLEARED },
      reports: dirs.unit,
      collect: collect('unit', dirs.unit),
    },
    scope.integration
      ? {
          name: 'test:integration',
          cmd: 'pnpm',
          args: ['test:integration'],
          env: { INTEGRATION_REPORT_DIR: dirs.integration },
          reports: dirs.integration,
          collect: collect('integration', dirs.integration),
        }
      : {
          name: 'test:integration',
          skip: `no path the integration suites depend on changed since merge-base ${base}`,
        },
    {
      name: 'zero-skipped',
      check: () => skippedProblems(tests, { unit: scope.full, integration: scope.integration }),
    },
    deploy
      ? { name: 'deploy:check', cmd: 'pnpm', args: ['deploy:check'] }
      : {
          name: 'deploy:check',
          skip: `no changes to deploy/, docker-compose.yml or scripts/gen-deploy.mjs since merge-base ${base}`,
        },
  ];
}

/**
 * Run one planned step and record it.
 * @param {object} d - gate dependencies.
 * @param {object} spec - step spec from planSteps.
 * @returns {Promise<object>} step record.
 */
async function runStep(d, spec) {
  const started = d.now().getTime();
  const done = (status, exitCode, reason) => {
    const step = { name: spec.name, status, exitCode, durationMs: d.now().getTime() - started };
    return reason ? { ...step, reason } : step;
  };
  if (spec.skip) return done('skipped', null, spec.skip);
  if (spec.check) {
    const problem = spec.check();
    return problem ? done('failed', FAIL_EXIT, problem) : done('passed', 0);
  }
  if (spec.reports) {
    rmSync(spec.reports, { recursive: true, force: true });
    mkdirSync(spec.reports, { recursive: true });
  }
  const env = { ...d.env, REQUIRE_INTEGRATION_SERVICES: '1', ...spec.env };
  // A step env value of undefined removes the variable (the unit `test` step runs without services).
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  const res = await d.runner(spec.cmd, spec.args, { cwd: d.root, env, tee: true });
  spec.collect?.(res);
  return res.status === 0 ? done('passed', 0) : done('failed', res.status ?? FAIL_EXIT);
}

/**
 * Write the result to test-results/gate/<sha>.json and latest.json.
 * @param {string} root - repo root.
 * @param {object} result - gate result.
 * @returns {void}
 */
function writeResult(root, result) {
  const dir = join(root, 'test-results', 'gate');
  mkdirSync(dir, { recursive: true });
  const text = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(join(dir, `${result.sha}.json`), text);
  writeFileSync(join(dir, 'latest.json'), text);
}

/**
 * Build the result object.
 * @param {object} parts - pieces collected during the run.
 * @returns {object} gate result (schema 1).
 */
function buildResult({ git, d, startedAt, versions, steps, tests, affected }) {
  return {
    schema: SCHEMA,
    sha: git.sha,
    baseSha: git.baseSha,
    branch: git.branch,
    dirty: git.dirty,
    startedAt,
    finishedAt: d.now().toISOString(),
    versions,
    steps,
    tests,
    affected,
  };
}

/**
 * Run the planned steps in order; the first failure stops the run and the rest become not_run.
 * @param {object} d - gate dependencies.
 * @param {object[]} specs - step specs.
 * @param {object[]} steps - records so far (mutated).
 * @returns {Promise<object | undefined>} the failed step record, if any.
 */
async function runPlan(d, specs, steps) {
  let failed;
  for (const spec of specs) {
    if (failed) {
      steps.push({ name: spec.name, status: 'not_run', exitCode: null, durationMs: 0 });
      continue;
    }
    const rec = await runStep(d, spec);
    steps.push(rec);
    if (rec.status === 'failed') {
      failed = rec;
      const cmd = spec.cmd ? [spec.cmd, ...spec.args].join(' ') : 'pnpm gate';
      d.err(
        `gate: FAILED at ${rec.name} (exit ${rec.exitCode})${rec.reason ? `: ${rec.reason}` : ''}`,
      );
      d.err(`gate: rerun with: ${cmd}`);
    }
  }
  return failed;
}

/**
 * Fill in defaults for the injectable dependencies.
 * @param {object} opts - caller options.
 * @returns {object} full dependencies.
 */
function withDefaults(opts) {
  return {
    affected: (argv) => resolveAffectedHere(argv, opts.env ?? process.env),
    argv: [],
    env: process.env,
    runner: execRunner,
    root: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    now: () => new Date(),
    nodeVersion: process.version,
    log: (m) => console.log(m),
    err: (m) => console.error(m),
    ...opts,
  };
}

/**
 * Finish a run: write the result, print the outcome and optionally post it to the PR.
 * @param {object} d - gate dependencies.
 * @param {object} args - parsed arguments.
 * @param {object} result - finished result.
 * @param {object | undefined} failed - failed step, if any.
 * @returns {Promise<{exitCode: number, result: object, block: string}>} outcome.
 */
async function finish(d, args, result, failed) {
  writeResult(d.root, result);
  const block = renderBlock(result);
  let exitCode = failed ? FAIL_EXIT : 0;
  if (!failed) d.log(`gate: PASSED on ${result.sha}`);
  if (args.pr && !result.dirty) exitCode = (await updatePr(d, args.pr, result)) || exitCode;
  else d.log(block);
  return { exitCode, result, block };
}

/**
 * Decide whether the gate must refuse before running any step (dirty worktree, PR head mismatch).
 * @param {object} d - gate dependencies.
 * @param {{pr?: string, allowDirty: boolean}} args - parsed arguments.
 * @param {{sha: string, dirty: boolean}} git - git state.
 * @returns {Promise<string | undefined>} refusal message, or undefined to go ahead.
 */
async function refusal(d, args, git) {
  if (git.dirty && !args.allowDirty) {
    return 'gate: refusing to run on a dirty worktree (the result must describe the commit); commit or stash, or pass --allow-dirty (the result is then marked dirty and can never verify)';
  }
  if (!args.pr) return undefined;
  if (git.dirty)
    return 'gate: a dirty (--allow-dirty) result cannot be posted to a PR; commit your changes first';
  const view = await fetchPr(d, args.pr);
  return headMismatch(args.pr, view.headRefOid, git.sha);
}

/**
 * Record the preflight as the first step; when it failed, every other step is not_run.
 * @param {object} d - gate dependencies.
 * @param {{missing: string[], message: string}} pre - preflight outcome.
 * @param {object[]} specs - the remaining step specs.
 * @returns {{steps: object[], failed: object | undefined}} step records and the failed step.
 */
function preflightSteps(d, pre, specs) {
  const ok = pre.missing.length === 0;
  const first = {
    name: 'preflight',
    status: ok ? 'passed' : 'failed',
    exitCode: ok ? 0 : FAIL_EXIT,
    durationMs: 0,
  };
  if (ok) return { steps: [first], failed: undefined };
  first.reason = `missing: ${pre.missing.map((m) => m.split(':')[0]).join(', ')}`;
  d.err(pre.message);
  d.err(`gate: FAILED at preflight (exit ${FAIL_EXIT})`);
  const rest = specs.map((s) => ({
    name: s.name,
    status: 'not_run',
    exitCode: null,
    durationMs: 0,
  }));
  return { steps: [first, ...rest], failed: first };
}

/**
 * Run the gate.
 * @param {object} [opts] - dependencies: argv, env, runner, root, now, nodeVersion, log, err,
 *   affected (resolves the affected set from scripts/affected.mjs arguments).
 * @returns {Promise<{exitCode: number, result?: object, block?: string}>} outcome.
 */
export async function runGate(opts = {}) {
  const d = withDefaults(opts);
  const args = parseArgs(d.argv);
  if (args.error) {
    d.err(`gate: ${args.error}\nusage: pnpm gate [--pr <n>] [--allow-dirty]`);
    return { exitCode: USAGE_EXIT };
  }
  const git = await gitInfo(d);
  const startedAt = d.now().toISOString();
  const pre = await preflight(d.env, (cmd, a) => d.runner(cmd, a, { cwd: d.root }));
  const refused = pre.missing.length === 0 ? await refusal(d, args, git) : undefined;
  if (refused) {
    d.err(refused);
    return { exitCode: FAIL_EXIT };
  }
  const pnpmV = await d.runner('pnpm', ['--version'], { cwd: d.root });
  const versions = {
    node: d.nodeVersion,
    pnpm: (pnpmV.stdout ?? '').trim() || 'unknown',
    cargo: pre.cargo,
  };
  const tests = zeroCounts();
  const dirs = {
    unit: join(d.root, 'test-results/gate/reports/unit'),
    integration: join(d.root, 'test-results/gate/reports/integration'),
  };
  const affected = resolveScope(d, git);
  d.log(`gate: affected ${JSON.stringify(affected)}`);
  const specs = planSteps(git, dirs, tests, affected);
  const { steps, failed: preFailed } = preflightSteps(d, pre, specs);
  const failed = preFailed ?? (await runPlan(d, specs, steps));
  const parts = { git, d, startedAt, versions, steps, tests, affected };
  return finish(d, args, buildResult(parts), failed);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  preferRustup();
  runGate({ argv: process.argv.slice(ARGS_OFFSET) }).then(
    (r) => process.exit(r.exitCode),
    (e) => {
      console.error(`gate: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(FAIL_EXIT);
    },
  );
}
