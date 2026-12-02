#!/usr/bin/env node
/**
 * Deletes merged remote branches, safely. One-off tool for the owner; remove it once the prune is done.
 * Usage: node scripts/prune-branches.mjs [--execute] [--include-closed-unmerged]
 *        [--remote <name>] [--repo <owner/name>]
 *
 * Reads live on every run: `git ls-remote --heads`, main's sha and every page of the repo's pull
 * requests. Merges are squashed, so `git branch --merged` is useless; a tip is compared with the
 * head sha of its PR. Groups, first match wins: KEEP (main, head of an open PR); G1 (tip is in main,
 * or a merged PR has this head ref and sha); G2 (a closed, unmerged PR has this head ref and sha);
 * G3 (everything else). No flag is a dry run: it prints the counts and writes a restore list
 * (`branch<TAB>sha<TAB>group<TAB>pr`) under the temp folder. `--execute` deletes G1 only,
 * `--include-closed-unmerged` adds G2; KEEP and G3 are never deleted. Each delete is
 * `git push --force-with-lease=refs/heads/<b>:<sha> <remote> :refs/heads/<b>`, so a branch that
 * moved since the listing is refused; a refused branch is reported, the rest go on, exit code 1.
 * The restore list is written first; if that fails nothing is deleted (exit 2).
 * Restore one branch: `git push <remote> <sha>:refs/heads/<branch>`.
 * GITHUB_TOKEN or GH_TOKEN (optional) is sent only as a header, never printed. Run `git fetch` first:
 * a tip missing from the clone cannot be checked for ancestry and may land in G3.
 */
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
/** Stops a runaway page loop; 100 pages hold 10,000 pull requests. */
const MAX_PAGES = 100;
/** argv index of the first user argument (after node and the script path). */
const FIRST_ARG_INDEX = 2;
const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_FAILED = 2;
const KIB = 1024;
const MAX_BUFFER_MIB = 64;
const MAX_BUFFER = MAX_BUFFER_MIB * KIB * KIB;

export const GROUPS = { KEEP: 'KEEP', G1: 'G1', G2: 'G2', G3: 'G3' };

/**
 * @typedef {{ branch: string, sha: string }} Head
 * @typedef {{ number: number, state: string, merged_at?: string | null, merged?: boolean,
 *   head: { ref: string, sha: string } }} Pull
 * @typedef {{ branch: string, sha: string, group: string, pr: number | null,
 *   reason: string }} Classified
 * @typedef {{ status: number | null, stdout: string, stderr?: string }} RunResult
 * @typedef {(cmd: string, args: string[]) => RunResult} Run
 */

/**
 * Whether a pull request was merged. The list endpoint has `merged_at`; `merged` is accepted too.
 * @param {Pull} pull - pull request.
 * @returns {boolean} true when merged.
 */
function isMerged(pull) {
  return pull.merged === true || (pull.merged_at !== undefined && pull.merged_at !== null);
}

/**
 * Put every branch of the remote in one group.
 * @param {{ heads: Head[], pulls: Pull[], mainSha: string,
 *   isAncestor: (sha: string, mainSha: string) => boolean }} input - live listing.
 * @returns {Classified[]} one row per branch, sorted by branch name.
 */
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

/**
 * Decide the group of one branch.
 * @param {{ branch: string, sha: string, same: Pull[], openRefs: Map<string, number>,
 *   byRef: Map<string, Pull[]>, mainSha: string,
 *   isAncestor: (sha: string, mainSha: string) => boolean }} input - the branch and its context.
 * @returns {{ group: string, pr: number | null, reason: string }} the verdict.
 */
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

/**
 * The G3 verdict: no rule above matched.
 * @param {Pull[]} pullsOfBranch - every PR that used this branch name.
 * @returns {{ group: string, pr: number | null, reason: string }} the verdict.
 */
function unmatched(pullsOfBranch) {
  const last = pullsOfBranch.reduce((max, p) => Math.max(max, p.number), 0);
  const note = last > 0 ? `; the branch moved since PR #${last}` : '; no PR has this tip';
  return { group: GROUPS.G3, pr: null, reason: `commits in neither main nor a PR head${note}` };
}

/**
 * Which groups a run may delete.
 * @param {{ execute: boolean, includeClosedUnmerged: boolean }} options - parsed flags.
 * @returns {string[]} group names; empty for a dry run.
 */
export function deletableGroups({ execute, includeClosedUnmerged }) {
  if (!execute) return [];
  return includeClosedUnmerged ? [GROUPS.G1, GROUPS.G2] : [GROUPS.G1];
}

/**
 * Parse the command line.
 * @param {string[]} argv - arguments without node and the script path.
 * @returns {{ execute: boolean, includeClosedUnmerged: boolean, remote: string,
 *   repo: string } | { error: string }} options, or the reason they are wrong.
 */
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

/**
 * Parse `git ls-remote --heads` output.
 * @param {string} text - the command's stdout.
 * @returns {Head[]} one entry per branch.
 */
export function parseLsRemote(text) {
  return text
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([sha, ref]) => /^[0-9a-f]{40,64}$/.test(sha ?? '') && ref?.startsWith(HEADS_PREFIX))
    .map(([sha, ref]) => ({ branch: ref.slice(HEADS_PREFIX.length), sha }));
}

/**
 * Read every page of the pull request list.
 * @param {{ fetchFn: typeof fetch, repo: string, token?: string }} input - client and repo.
 * @returns {Promise<Pull[]>} all pull requests, any state.
 */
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

/**
 * The restore list text: `branch<TAB>sha<TAB>group<TAB>pr` per line.
 * @param {Classified[]} rows - classified branches.
 * @returns {string} file content.
 */
export function restoreList(rows) {
  return rows.map((r) => `${r.branch}\t${r.sha}\t${r.group}\t${r.pr ?? '-'}\n`).join('');
}

/**
 * The arguments of one lease-guarded delete.
 * @param {string} remote - remote name.
 * @param {string} branch - branch name.
 * @param {string} sha - the tip the listing saw.
 * @returns {string[]} git arguments.
 */
export function deleteArgs(remote, branch, sha) {
  return [
    'push',
    `--force-with-lease=${HEADS_PREFIX}${branch}:${sha}`,
    remote,
    `:${HEADS_PREFIX}${branch}`,
  ];
}

/**
 * Delete the chosen rows one by one; a refused branch does not stop the rest.
 * @param {{ rows: Classified[], remote: string, run: Run, log: (line: string) => void }} input - what to delete.
 * @returns {number} how many were refused.
 */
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

/**
 * Read the live state: heads, main's sha and pull requests.
 * @param {{ options: { remote: string, repo: string }, run: Run, fetchFn: typeof fetch,
 *   token?: string }} input - how to read.
 * @returns {Promise<{ heads: Head[], mainSha: string, pulls: Pull[] }>} the listing.
 */
async function readLive({ options, run, fetchFn, token }) {
  const listing = run('git', ['ls-remote', '--heads', options.remote]);
  if (listing.status !== 0) throw new Error(`git ls-remote --heads ${options.remote} failed`);
  const heads = parseLsRemote(listing.stdout);
  const mainSha = heads.find((h) => h.branch === MAIN_BRANCH)?.sha;
  if (!mainSha) throw new Error(`${options.remote} has no ${MAIN_BRANCH} branch`);
  const pulls = await fetchAllPulls({ fetchFn, repo: options.repo, token });
  return { heads, mainSha, pulls };
}

/**
 * Whether a commit exists in the local object store.
 * @param {Run} run - command runner.
 * @param {string} sha - commit sha.
 * @returns {boolean} true when present.
 */
function hasCommit(run, sha) {
  return run('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0;
}

/**
 * The whole run, with every side effect injected.
 * @param {{ argv: string[], env: Record<string, string | undefined>, run: Run,
 *   fetchFn: typeof fetch, writeRestoreFile: (content: string) => string,
 *   log: (line: string) => void }} deps - arguments and side effects.
 * @returns {Promise<number>} the exit code.
 */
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

/**
 * Write the restore list and say where it is; false when the write failed.
 * @param {{ rows: Classified[], writeRestoreFile: (content: string) => string,
 *   log: (line: string) => void }} input - rows and side effects.
 * @returns {boolean} true when written.
 */
function saveRestoreList({ rows, writeRestoreFile, log }) {
  try {
    log('restore list: ' + writeRestoreFile(restoreList(rows)));
    return true;
  } catch (error) {
    log('error: could not write the restore list, nothing deleted: ' + String(error));
    return false;
  }
}

/**
 * Classify the live listing against the local object store.
 * @param {{ live: { heads: Head[], mainSha: string, pulls: Pull[] }, run: Run,
 *   options: { remote: string } }} input - the listing and how to ask git.
 * @returns {{ rows: Classified[], missing: string[] }} the rows and the tips this clone lacks.
 */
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

/**
 * Print the group counts, the missing-tip note and what a delete would do.
 * @param {{ plan: { rows: Classified[], missing: string[] },
 *   options: { execute: boolean, remote: string }, log: (line: string) => void }} input - output.
 * @returns {void}
 */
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

/**
 * Real command runner.
 * @param {string} cmd - executable.
 * @param {string[]} args - arguments.
 * @returns {RunResult} status, stdout and stderr.
 */
function realRun(cmd, args) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * Write the restore list under the temp folder.
 * @param {string} content - file content.
 * @returns {string} the file path.
 */
function writeRestoreToTemp(content) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'prune-branches-')), 'restore.tsv');
  writeFileSync(file, content, { flag: 'wx' });
  return file;
}

/**
 * CLI entry.
 * @returns {Promise<void>}
 */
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
