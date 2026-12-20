#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { isEntry } from './is-entry.mjs';

const DEFAULT_REPO = 'SCD-24/magnet';
const DEFAULT_REMOTE = 'origin';
const MAIN_BRANCH = 'main';
const HEADS_PREFIX = 'refs/heads/';
const API_BASE = 'https://api.github.com';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const FIRST_ARG_INDEX = 2;
const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_FAILED = 2;
const KIB = 1024;
const MAX_BUFFER_MIB = 64;
const MAX_BUFFER = MAX_BUFFER_MIB * KIB * KIB;

export const GROUPS = { KEEP: 'KEEP', G1: 'G1', G2: 'G2', G3: 'G3' };

function isMerged(pull) {
  return pull.merged === true || (pull.merged_at !== undefined && pull.merged_at !== null);
}

export function classifyBranches({ heads, pulls, mainSha, isAncestor }) {
  const openRefs = new Map();
  const byRef = new Map();
  for (const pull of pulls) {
    const ref = pull.head.ref;
    if (pull.state === 'open') openRefs.set(ref, pull.number);
    byRef.set(ref, [...(byRef.get(ref) ?? []), pull]);
  }
  const rows = heads.map(({ branch, sha }) => {
    const same = (byRef.get(branch) ?? []).filter((p) => p.head.sha === sha);
    return { branch, sha, ...decide({ branch, sha, same, openRefs, byRef, mainSha, isAncestor }) };
  });
  return rows.sort((a, b) => (a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0));
}

function decide({ branch, sha, same, openRefs, byRef, mainSha, isAncestor }) {
  if (branch === MAIN_BRANCH) return { group: GROUPS.KEEP, pr: null, reason: 'the main branch' };
  if (openRefs.has(branch)) {
    return { group: GROUPS.KEEP, pr: openRefs.get(branch) ?? null, reason: 'head of an open PR' };
  }
  if (isAncestor(sha, mainSha)) return { group: GROUPS.G1, pr: null, reason: 'tip is in main' };
  const merged = same.find(isMerged);
  if (merged) {
    return {
      group: GROUPS.G1,
      pr: merged.number,
      reason: `tip equals the head of merged PR #${merged.number}`,
    };
  }
  const closed = same.find((p) => p.state === 'closed');
  if (closed) {
    return {
      group: GROUPS.G2,
      pr: closed.number,
      reason: `tip equals the head of closed, unmerged PR #${closed.number}`,
    };
  }
  return unmatched(byRef.get(branch) ?? []);
}

function unmatched(pullsOfBranch) {
  const last = pullsOfBranch.reduce((max, p) => Math.max(max, p.number), 0);
  const note = last > 0 ? `; the branch moved since PR #${last}` : '; no PR has this tip';
  return { group: GROUPS.G3, pr: null, reason: `commits in neither main nor a PR head${note}` };
}

export function deletableGroups({ execute, includeClosedUnmerged }) {
  if (!execute) return [];
  return includeClosedUnmerged ? [GROUPS.G1, GROUPS.G2] : [GROUPS.G1];
}

export function parseArgs(argv) {
  const options = {
    execute: false,
    includeClosedUnmerged: false,
    remote: DEFAULT_REMOTE,
    repo: DEFAULT_REPO,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--execute') options.execute = true;
    else if (arg === '--include-closed-unmerged') options.includeClosedUnmerged = true;
    else if (arg === '--remote' || arg === '--repo') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value` };
      if (arg === '--remote') options.remote = value;
      else options.repo = value;
      i += 1;
    } else return { error: `unknown argument ${arg}` };
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(options.repo)) return { error: `bad --repo ${options.repo}` };
  return options;
}

export function parseLsRemote(text) {
  return text
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([sha, ref]) => /^[0-9a-f]{40,64}$/.test(sha ?? '') && ref?.startsWith(HEADS_PREFIX))
    .map(([sha, ref]) => ({ branch: ref.slice(HEADS_PREFIX.length), sha }));
}

export async function fetchAllPulls({ fetchFn, repo, token }) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'prune-branches' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const pulls = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${API_BASE}/repos/${repo}/pulls?state=all&per_page=${PAGE_SIZE}&page=${page}`;
    const response = await fetchFn(url, { headers });
    if (!response.ok) throw new Error(`GET pulls page ${page} failed with HTTP ${response.status}`);
    const batch = await response.json();
    if (!Array.isArray(batch)) throw new Error(`GET pulls page ${page} did not return a list`);
    pulls.push(...batch);
    if (batch.length < PAGE_SIZE) return pulls;
  }
  throw new Error(`more than ${MAX_PAGES} pages of pull requests; refusing to guess`);
}

export function restoreList(rows) {
  return rows.map((r) => `${r.branch}\t${r.sha}\t${r.group}\t${r.pr ?? '-'}\n`).join('');
}

export function deleteArgs(remote, branch, sha) {
  return [
    'push',
    `--force-with-lease=${HEADS_PREFIX}${branch}:${sha}`,
    remote,
    `:${HEADS_PREFIX}${branch}`,
  ];
}

function deleteRows({ rows, remote, run, log }) {
  let refused = 0;
  for (const row of rows) {
    const result = run('git', deleteArgs(remote, row.branch, row.sha));
    if (result.status === 0) {
      log(`deleted ${row.branch} ${row.sha} (${row.group})`);
    } else {
      refused += 1;
      const why = (result.stderr ?? '').trim().split('\n').slice(-1)[0] ?? '';
      log(`REFUSED ${row.branch} ${row.sha} (${row.group}): ${why}`);
    }
  }
  return refused;
}

async function readLive({ options, run, fetchFn, token }) {
  const listing = run('git', ['ls-remote', '--heads', options.remote]);
  if (listing.status !== 0) throw new Error(`git ls-remote --heads ${options.remote} failed`);
  const heads = parseLsRemote(listing.stdout);
  const mainSha = heads.find((h) => h.branch === MAIN_BRANCH)?.sha;
  if (!mainSha) throw new Error(`${options.remote} has no ${MAIN_BRANCH} branch`);
  const pulls = await fetchAllPulls({ fetchFn, repo: options.repo, token });
  return { heads, mainSha, pulls };
}

function hasCommit(run, sha) {
  return run('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0;
}

export async function prune({ argv, env, run, fetchFn, writeRestoreFile, log }) {
  const options = parseArgs(argv);
  if ('error' in options) {
    log(`error: ${options.error}`);
    return EXIT_FAILED;
  }
  let plan;
  try {
    const token = env.GITHUB_TOKEN ?? env.GH_TOKEN;
    plan = planRun({ live: await readLive({ options, run, fetchFn, token }), run, options });
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILED;
  }
  reportPlan({ plan, options, log });
  if (!saveRestoreList({ rows: plan.rows, writeRestoreFile, log })) return EXIT_FAILED;
  if (!options.execute) return EXIT_OK;
  const groups = deletableGroups(options);
  const doomed = plan.rows.filter((r) => groups.includes(r.group));
  const refused = deleteRows({ rows: doomed, remote: options.remote, run, log });
  log(`deleted ${doomed.length - refused}, refused ${refused}`);
  return refused > 0 ? EXIT_REFUSED : EXIT_OK;
}

function saveRestoreList({ rows, writeRestoreFile, log }) {
  try {
    log('restore list: ' + writeRestoreFile(restoreList(rows)));
    return true;
  } catch (error) {
    log('error: could not write the restore list, nothing deleted: ' + String(error));
    return false;
  }
}

function planRun({ live, run, options }) {
  if (!hasCommit(run, live.mainSha)) {
    throw new Error(`main ${live.mainSha} is not in this clone; run git fetch ${options.remote}`);
  }
  const missing = live.heads.filter((h) => !hasCommit(run, h.sha)).map((h) => h.sha);
  const isAncestor = (sha, mainSha) =>
    !missing.includes(sha) &&
    run('git', ['merge-base', '--is-ancestor', sha, mainSha]).status === 0;
  return { rows: classifyBranches({ ...live, isAncestor }), missing };
}

function reportPlan({ plan, options, log }) {
  for (const group of Object.values(GROUPS)) {
    log(`${group}: ${plan.rows.filter((r) => r.group === group).length}`);
  }
  if (plan.missing.length > 0) {
    log(
      `note: ${plan.missing.length} tips are not in this clone (run git fetch ${options.remote}); they cannot be G1 by ancestry`,
    );
  }
  if (options.execute) return;
  const count = (g) => plan.rows.filter((r) => r.group === g).length;
  log(
    `dry run: nothing deleted. --execute would delete ${count(GROUPS.G1)} (G1); ` +
      `with --include-closed-unmerged ${count(GROUPS.G1) + count(GROUPS.G2)} (G1 + G2).`,
  );
}

function realRun(cmd, args) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function writeRestoreToTemp(content) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'prune-branches-')), 'restore.tsv');
  writeFileSync(file, content, { flag: 'wx' });
  return file;
}

async function main() {
  process.exitCode = await prune({
    argv: process.argv.slice(FIRST_ARG_INDEX),
    env: process.env,
    run: realRun,
    fetchFn: globalThis.fetch,
    writeRestoreFile: writeRestoreToTemp,
    log: (line) => console.log(line),
  });
}

if (isEntry(process.argv[1], import.meta.url)) await main();
