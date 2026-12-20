import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseListTotal, prepareMergeOutput, summarise } from './run-shards-report.js';

export { parseListTotal, prepareMergeOutput, summarise } from './run-shards-report.js';

const CONFIG = 'e2e/playwright.config.ts';
const DEFAULT_SHARDS = 2;
const DEFAULT_PORT_BASE = 4800;
const MAX_PORT = 65535;
const PORTS_PER_RUN = 2;
const FIRST_USER_ARG = 2;
const BLOB_DIR = 'blob-report';
const VISUAL_PROJECTS = [
  'visual-desktop-light',
  'visual-desktop-dark',
  'visual-mobile-light',
  'visual-mobile-dark',
];

export function parseShards(raw) {
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new Error(`E2E_SHARDS must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

const VISUAL_MODES = ['all', 'only', 'skip'];

export function parseVisualMode(raw) {
  if (raw === undefined || raw === '') return 'all';
  if (!VISUAL_MODES.includes(raw)) {
    throw new Error(
      `E2E_VISUAL must be one of ${VISUAL_MODES.join(', ')}, got ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

function parsePortBase(raw, runs) {
  const base = raw === undefined || raw === '' ? DEFAULT_PORT_BASE : raw;
  if (!/^\d+$/.test(String(base))) {
    throw new Error(`E2E_PORT_BASE must be an integer, got ${JSON.stringify(raw)}`);
  }
  const first = Number(base);
  const highest = first + PORTS_PER_RUN * runs - 1;
  if (first < 1 || highest > MAX_PORT) {
    throw new Error(
      `E2E_PORT_BASE ${first} needs ports ${first}..${highest}, which must lie within 1..${MAX_PORT}`,
    );
  }
  return first;
}

function isolatedEnv({ name, index, base, cwd }) {
  return {
    E2E_MOCK_PORT: String(base + PORTS_PER_RUN * index),
    E2E_WEB_PORT: String(base + PORTS_PER_RUN * index + 1),
    E2E_REUSE_SERVER: '0',
    E2E_OUTPUT_DIR: resolve(cwd, 'test-results', name),
    E2E_VITE_CACHE_DIR: resolve(cwd, 'node_modules', '.vite-e2e', name),
    E2E_WORKERS: '1',
    PLAYWRIGHT_BLOB_OUTPUT_DIR: resolve(cwd, BLOB_DIR, name),
  };
}

function stripProjects(args) {
  const kept = [];
  let inValues = false;
  for (const arg of args) {
    const isFlag = arg === '--project' || arg === '-p';
    if (isFlag || arg.startsWith('--project=') || arg.startsWith('-p=')) {
      inValues = isFlag;
    } else if (!inValues || arg.startsWith('-')) {
      inValues = false;
      kept.push(arg);
    }
  }
  return { kept, removed: kept.length < args.length };
}

function isFileFilter(arg) {
  return !arg.startsWith('-') && (arg.endsWith('.spec.ts') || arg.includes('/'));
}

const mentionsVisual = (filter) => filter.includes('visual');

function makeRun({ name, index, base, cwd, selectors, userArgs }) {
  const base_ = ['test', '-c', CONFIG];
  return {
    name,
    env: isolatedEnv({ name, index, base, cwd }),
    args: [...base_, ...selectors, '--reporter=blob,dot', ...userArgs],
    listArgs: [...base_, '--list', '--reporter=list', ...selectors, ...userArgs],
  };
}

function validateShardCount(shards) {
  const count = shards ?? DEFAULT_SHARDS;
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`E2E_SHARDS must be a positive integer, got ${String(shards)}`);
  }
  return count;
}

function behaviouralRuns({ count, base, cwd, userArgs, filters }) {
  return Array.from({ length: count }, (_, i) => {
    const common = { index: i, base, cwd, userArgs };
    const selectors = ['--project=chromium', `--shard=${i + 1}/${count}`];
    return {
      ...makeRun({ ...common, name: `shard-${i + 1}`, selectors }),
      noTestsOk: filters.length > 0 && filters.every(mentionsVisual),
      fullListArgs: makeRun({ ...common, name: 'full', selectors: ['--project=chromium'] })
        .listArgs,
    };
  });
}

function visualRun({ count, base, cwd, userArgs, filters, mode }) {
  if (mode === 'skip') return null;
  if (filters.length > 0 && !filters.some(mentionsVisual)) return null;
  const selectors = VISUAL_PROJECTS.map((p) => `--project=${p}`);
  return makeRun({
    name: 'visual',
    index: mode === 'only' ? 0 : count,
    base,
    cwd,
    selectors,
    userArgs,
  });
}

export function planShards({ shards, args = [], env = {}, cwd = process.cwd() } = {}) {
  const count = validateShardCount(shards);
  const mode = parseVisualMode(env.E2E_VISUAL);
  const runCount = { all: count + 1, only: 1, skip: count }[mode];
  const base = parsePortBase(env.E2E_PORT_BASE, runCount);
  const { kept: userArgs, removed } = stripProjects(args);
  const warnings = removed
    ? ['--project is owned by the shard runner (shards: chromium, visual: visual-*); ignoring it']
    : [];
  const filters = userArgs.filter(isFileFilter);
  const common = { count, base, cwd, userArgs, filters, mode };
  const behavioural = mode === 'only' ? [] : behaviouralRuns(common);
  const visual = visualRun(common);
  if (!visual && mode === 'all')
    warnings.push('visual run skipped: file filters given and none mentions "visual"');
  return {
    blobDir: resolve(cwd, BLOB_DIR),
    behavioural,
    visual,
    visualMode: mode,
    hasFilters: filters.length > 0,
    warnings,
  };
}

function collectBlobs(plan) {
  const mergeDir = resolve(plan.blobDir, 'merged');
  mkdirSync(mergeDir, { recursive: true });
  const counts = {};
  for (const entry of [...plan.behavioural, plan.visual].filter(Boolean)) {
    counts[entry.name] = 0;
    const dir = entry.env.PLAYWRIGHT_BLOB_OUTPUT_DIR;
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.zip'))) {
      copyFileSync(resolve(dir, file), resolve(mergeDir, `${entry.name}-${file}`));
      counts[entry.name]++;
    }
  }
  return { mergeDir, counts };
}

function spawnPlaywright(label, args, env, onLine) {
  return new Promise((done) => {
    const child = spawn('playwright', args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    createInterface({ input: child.stdout }).on('line', (l) => onLine(l, false));
    createInterface({ input: child.stderr }).on('line', (l) => onLine(l, true));
    child.on('error', (err) => {
      console.error(`[${label}] could not start playwright: ${err.message}`);
      done(1);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}

function run(name, args, env) {
  return spawnPlaywright(name, args, env, (line, isErr) => {
    (isErr ? console.error : console.log)(`[${name}] ${line}`);
  });
}

async function capture(name, args, env) {
  const lines = [];
  const code = await spawnPlaywright(name, args, env, (line) => lines.push(line));
  return { code, text: lines.join('\n') };
}

const NO_TESTS = /No tests found/i;

async function listRun(entry) {
  const res = await capture(entry.name, entry.listArgs, entry.env);
  if (res.code === 0) return { total: parseListTotal(res.text) };
  if (entry.fullListArgs) {
    const full = await capture(entry.name, entry.fullListArgs, entry.env);
    if (full.code === 0) return { total: 0 };
    if (entry.noTestsOk && NO_TESTS.test(full.text)) return { total: 0 };
    return { error: `${entry.name}: playwright --list failed (exit ${full.code})\n${full.text}` };
  }
  if (NO_TESTS.test(res.text)) return { total: 0 };
  return { error: `${entry.name}: playwright --list failed (exit ${res.code})\n${res.text}` };
}

function validateWorkers(env) {
  const workers = Number.parseInt(env.E2E_WORKERS ?? '1', 10);
  if (workers > 1) {
    throw new Error(
      'E2E_WORKERS>1 is unsupported: specs share one mock server per run; use test:e2e:shards instead',
    );
  }
}

function resolvePlan(env, argv) {
  try {
    validateWorkers(env);
    const shards = parseShards(env.E2E_SHARDS);
    const args = argv.slice(FIRST_USER_ARG).filter((arg) => arg !== '--');
    return planShards({ shards, args, env });
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return null;
  }
}

async function listAll(runs) {
  const listings = await Promise.all(runs.map((r) => listRun(r)));
  const errors = listings.filter((l) => l.error).map((l) => l.error);
  if (errors.length > 0) {
    console.error(`E2E failed: ${errors.join('\n')}`);
    return null;
  }
  const listed = Object.fromEntries(runs.map((r, i) => [r.name, listings[i].total]));
  const expectedTotal = Object.values(listed).reduce((a, b) => a + b, 0);
  if (expectedTotal === 0) {
    console.error('E2E failed: zero tests ran (nothing listed)');
    return null;
  }
  return { listed, expectedTotal };
}

async function executeRuns(plan, listed) {
  const codes = {};
  const exec = async (r) => {
    codes[r.name] = listed[r.name] > 0 ? await run(r.name, r.args, r.env) : 0;
  };
  await Promise.all(plan.behavioural.map(exec));
  if (plan.visual) await exec(plan.visual);
  return codes;
}

function readStats(jsonFile) {
  try {
    return JSON.parse(readFileSync(jsonFile, 'utf8')).stats ?? null;
  } catch {
    return null;
  }
}

async function mergeAndReadStats(plan, runs, codes, listed) {
  const jsonFile = resolve(process.cwd(), 'test-results', 'merged-report.json');
  mkdirSync(resolve(process.cwd(), 'test-results'), { recursive: true });
  const { mergeDir, counts } = collectBlobs(plan);
  for (const r of runs) {
    console.log(
      `[${r.name}] exit ${codes[r.name]}, ${listed[r.name]} listed, ${counts[r.name]} blob(s)`,
    );
  }
  prepareMergeOutput(jsonFile);
  const mergeCode = await run('merge', ['merge-reports', '--reporter=html,json', mergeDir], {
    PLAYWRIGHT_JSON_OUTPUT_NAME: jsonFile,
    PLAYWRIGHT_HTML_OPEN: 'never',
  });
  return { stats: readStats(jsonFile), mergeCode, counts };
}

function report({ plan, runs, codes, listed, expectedTotal, merged }) {
  const shape =
    plan.behavioural.length === 0
      ? 'visual only'
      : `${plan.behavioural.length} shards${plan.visual ? ' + visual' : ''}`;
  const results = runs.map((r) => ({
    name: r.name,
    code: codes[r.name],
    expected: listed[r.name],
    blobs: merged.counts[r.name],
  }));
  const { failures, line } = summarise(merged.stats, results, expectedTotal, shape);
  console.log(line);
  if (merged.mergeCode !== 0) failures.push(`merge-reports (exit ${merged.mergeCode})`);
  if (failures.length > 0) {
    console.error(`E2E failed: ${failures.join(', ')}`);
    return 1;
  }
  return 0;
}

export async function main({ env = process.env, argv = process.argv } = {}) {
  const plan = resolvePlan(env, argv);
  if (!plan) return 1;
  for (const warning of plan.warnings) console.warn(`E2E: ${warning}`);
  rmSync(plan.blobDir, { recursive: true, force: true });
  const runs = [...plan.behavioural, plan.visual].filter(Boolean);
  const listing = await listAll(runs);
  if (!listing) return 1;
  const { listed, expectedTotal } = listing;
  const codes = await executeRuns(plan, listed);
  const merged = await mergeAndReadStats(plan, runs, codes, listed);
  return report({ plan, runs, codes, listed, expectedTotal, merged });
}

if (process.argv[1]?.endsWith('run-shards.js')) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
