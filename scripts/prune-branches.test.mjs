/**
 * Tests for prune-branches.mjs with fakes only: no network, no git remote.
 * Run with: node --test scripts/prune-branches.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyBranches,
  deleteArgs,
  deletableGroups,
  fetchAllPulls,
  parseArgs,
  parseLsRemote,
  prune,
  restoreList,
} from './prune-branches.mjs';

const sha = (n) => String(n).padStart(40, '0');
const MAIN = sha(1);
const mergedPull = (number, ref, headSha) => ({
  number,
  state: 'closed',
  merged_at: '2026-01-01T00:00:00Z',
  head: { ref, sha: headSha },
});
const closedPull = (number, ref, headSha) => ({
  number,
  state: 'closed',
  merged_at: null,
  head: { ref, sha: headSha },
});
const openPull = (number, ref, headSha) => ({
  number,
  state: 'open',
  merged_at: null,
  head: { ref, sha: headSha },
});

/** Classify with a fixed set of ancestor tips. */
const classify = (heads, pulls, ancestors = []) =>
  classifyBranches({
    heads,
    pulls,
    mainSha: MAIN,
    isAncestor: (tip) => ancestors.includes(tip),
  });
const groupOf = (rows, branch) => rows.find((r) => r.branch === branch)?.group;

test('main is KEEP even when it is an ancestor of itself', () => {
  const rows = classify([{ branch: 'main', sha: MAIN }], [], [MAIN]);
  assert.equal(groupOf(rows, 'main'), 'KEEP');
});

test('the head ref of an open PR is KEEP, even when the tip is in main', () => {
  const rows = classify(
    [{ branch: 'feat/a', sha: sha(2) }],
    [openPull(5, 'feat/a', sha(2))],
    [sha(2)],
  );
  assert.equal(groupOf(rows, 'feat/a'), 'KEEP');
  assert.equal(rows[0].pr, 5);
});

test('a tip that is an ancestor of main is G1', () => {
  const rows = classify([{ branch: 'old', sha: sha(3) }], [], [sha(3)]);
  assert.equal(groupOf(rows, 'old'), 'G1');
});

test('a squash-merged branch (not an ancestor, tip equals the merged PR head) is G1', () => {
  const rows = classify([{ branch: 'feat/sq', sha: sha(4) }], [mergedPull(7, 'feat/sq', sha(4))]);
  assert.equal(groupOf(rows, 'feat/sq'), 'G1');
  assert.equal(rows[0].pr, 7);
});

test('a merged PR whose branch moved since is G3', () => {
  const rows = classify(
    [{ branch: 'feat/moved', sha: sha(6) }],
    [mergedPull(8, 'feat/moved', sha(5))],
  );
  assert.equal(groupOf(rows, 'feat/moved'), 'G3');
  assert.match(rows[0].reason, /moved since PR #8/);
});

test('a closed, unmerged PR with the same tip is G2', () => {
  const rows = classify([{ branch: 'feat/x', sha: sha(9) }], [closedPull(3, 'feat/x', sha(9))]);
  assert.equal(groupOf(rows, 'feat/x'), 'G2');
  assert.equal(rows[0].pr, 3);
});

test('a branch with no PR and commits outside main is G3', () => {
  const rows = classify([{ branch: 'ci/verify', sha: sha(10) }], []);
  assert.equal(groupOf(rows, 'ci/verify'), 'G3');
});

test('an old closed PR does not hide a newer open PR on the same ref', () => {
  const pulls = [closedPull(1, 'feat/r', sha(11)), openPull(2, 'feat/r', sha(12))];
  assert.equal(groupOf(classify([{ branch: 'feat/r', sha: sha(12) }], pulls), 'feat/r'), 'KEEP');
});

test('rows are sorted by branch name', () => {
  const heads = [
    { branch: 'b', sha: sha(2) },
    { branch: 'a', sha: sha(3) },
  ];
  assert.deepEqual(
    classify(heads, []).map((r) => r.branch),
    ['a', 'b'],
  );
});

test('parseArgs reads the flags and rejects unknown ones', () => {
  assert.deepEqual(parseArgs([]), {
    execute: false,
    includeClosedUnmerged: false,
    remote: 'origin',
    repo: 'SCD-24/magnet',
  });
  assert.equal(parseArgs(['--execute', '--include-closed-unmerged']).execute, true);
  assert.equal('error' in parseArgs(['--delete']), true);
  assert.equal('error' in parseArgs(['--remote']), true);
  assert.equal('error' in parseArgs(['--repo', 'not a repo']), true);
});

test('deletableGroups: none without --execute, G1 with it, G1 and G2 with both flags, never G3', () => {
  assert.deepEqual(deletableGroups({ execute: false, includeClosedUnmerged: true }), []);
  assert.deepEqual(deletableGroups({ execute: true, includeClosedUnmerged: false }), ['G1']);
  assert.deepEqual(deletableGroups({ execute: true, includeClosedUnmerged: true }), ['G1', 'G2']);
});

test('the delete is a push whose lease carries the sha', () => {
  assert.deepEqual(deleteArgs('origin', 'feat/a', sha(2)), [
    'push',
    `--force-with-lease=refs/heads/feat/a:${sha(2)}`,
    'origin',
    ':refs/heads/feat/a',
  ]);
});

test('parseLsRemote keeps heads only', () => {
  const text = `${sha(1)}\trefs/heads/main\n${sha(2)}\trefs/heads/feat/a\n${sha(3)}\trefs/tags/v1\n\n`;
  assert.deepEqual(parseLsRemote(text), [
    { branch: 'main', sha: sha(1) },
    { branch: 'feat/a', sha: sha(2) },
  ]);
});

test('restoreList has branch, sha, group and pr separated by tabs', () => {
  const text = restoreList([
    { branch: 'a', sha: sha(2), group: 'G1', pr: 4, reason: '' },
    { branch: 'b', sha: sha(3), group: 'G3', pr: null, reason: '' },
  ]);
  assert.equal(text, `a\t${sha(2)}\tG1\t4\nb\t${sha(3)}\tG3\t-\n`);
});

test('fetchAllPulls reads every page and sends the token only as a header', async () => {
  const pages = [Array(100).fill(openPull(1, 'a', sha(2))), [openPull(2, 'b', sha(3))]];
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, status: 200, json: async () => pages[seen.length - 1] };
  };
  const pulls = await fetchAllPulls({ fetchFn, repo: 'SCD-24/magnet', token: 'sekrit' });
  assert.equal(pulls.length, 101);
  assert.match(seen[0].url, /\/repos\/SCD-24\/magnet\/pulls\?state=all&per_page=100&page=1$/);
  assert.match(seen[1].url, /page=2$/);
  assert.equal(seen[0].init.headers.Authorization, 'Bearer sekrit');
  assert.equal(
    seen.some((s) => s.url.includes('sekrit')),
    false,
  );
});

test('fetchAllPulls throws on an HTTP error', async () => {
  const fetchFn = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(() => fetchAllPulls({ fetchFn, repo: 'a/b' }), /HTTP 403/);
});

/**
 * A fake world: a remote with branches, PRs, and a git that records every call.
 * @param {{ branches: { branch: string, sha: string }[], pulls: object[], ancestors?: string[],
 *   refuse?: string[], missing?: string[], restoreFails?: boolean }} world - the fixture.
 * @returns {{ calls: string[][], events: string[], logs: string[], deps: object }} fakes.
 */
function fakeWorld({
  branches,
  pulls,
  ancestors = [],
  refuse = [],
  missing = [],
  restoreFails = false,
}) {
  const calls = [];
  const events = [];
  const logs = [];
  const lsRemote = branches.map((b) => `${b.sha}\trefs/heads/${b.branch}`).join('\n');
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'ls-remote') return { status: 0, stdout: lsRemote };
    if (args[0] === 'cat-file')
      return { status: missing.some((m) => args[2].startsWith(m)) ? 1 : 0, stdout: '' };
    if (args[0] === 'merge-base')
      return { status: ancestors.includes(args[2]) ? 0 : 1, stdout: '' };
    if (args[0] === 'push') {
      events.push('push');
      const ref = args[3].slice(1);
      const refused = refuse.some((b) => ref === `refs/heads/${b}`);
      return { status: refused ? 1 : 0, stdout: '', stderr: refused ? 'stale info' : '' };
    }
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  const fetchFn = async () => ({ ok: true, status: 200, json: async () => pulls });
  const writeRestoreFile = (content) => {
    events.push('restore');
    if (restoreFails) throw new Error('disk full');
    logs.push(`CONTENT:${content}`);
    return '/tmp/restore.tsv';
  };
  return {
    calls,
    events,
    logs,
    pushes: () => calls.filter((c) => c[1] === 'push'),
    deps: { env: {}, run, fetchFn, writeRestoreFile, log: (l) => logs.push(l) },
  };
}

const WORLD = {
  branches: [
    { branch: 'main', sha: MAIN },
    { branch: 'g1-ancestor', sha: sha(20) },
    { branch: 'g1-squash', sha: sha(21) },
    { branch: 'g2-closed', sha: sha(22) },
    { branch: 'g3-moved', sha: sha(24) },
    { branch: 'g3-nopr', sha: sha(25) },
    { branch: 'keep-open', sha: sha(26) },
  ],
  pulls: [
    mergedPull(1, 'g1-squash', sha(21)),
    closedPull(2, 'g2-closed', sha(22)),
    mergedPull(3, 'g3-moved', sha(23)),
    openPull(4, 'keep-open', sha(26)),
  ],
  ancestors: [sha(20)],
};
const pushedBranches = (world) => world.pushes().map((c) => c[4].slice(1 + 'refs/heads/'.length));

test('no flag issues zero push calls, prints counts and writes the restore list', async () => {
  const world = fakeWorld(WORLD);
  const code = await prune({ argv: [], ...world.deps });
  assert.equal(code, 0);
  assert.equal(world.pushes().length, 0);
  assert.ok(world.logs.includes('G1: 2'));
  assert.ok(world.logs.includes('G2: 1'));
  assert.ok(world.logs.includes('G3: 2'));
  assert.ok(world.logs.includes('KEEP: 2'));
  assert.ok(world.logs.includes('restore list: /tmp/restore.tsv'));
  assert.ok(world.events.includes('restore'));
});

test('--execute deletes G1 only', async () => {
  const world = fakeWorld(WORLD);
  const code = await prune({ argv: ['--execute'], ...world.deps });
  assert.equal(code, 0);
  assert.deepEqual(pushedBranches(world).sort(), ['g1-ancestor', 'g1-squash']);
});

test('G2 is deleted only with --include-closed-unmerged', async () => {
  const without = fakeWorld(WORLD);
  await prune({ argv: ['--execute'], ...without.deps });
  assert.equal(pushedBranches(without).includes('g2-closed'), false);
  const withFlag = fakeWorld(WORLD);
  await prune({ argv: ['--execute', '--include-closed-unmerged'], ...withFlag.deps });
  assert.deepEqual(pushedBranches(withFlag).sort(), ['g1-ancestor', 'g1-squash', 'g2-closed']);
});

test('--include-closed-unmerged alone is still a dry run', async () => {
  const world = fakeWorld(WORLD);
  await prune({ argv: ['--include-closed-unmerged'], ...world.deps });
  assert.equal(world.pushes().length, 0);
});

test('G3 and KEEP are never deleted, with every flag', async () => {
  const world = fakeWorld(WORLD);
  await prune({ argv: ['--execute', '--include-closed-unmerged'], ...world.deps });
  const pushed = pushedBranches(world);
  for (const safe of ['main', 'g3-moved', 'g3-nopr', 'keep-open']) {
    assert.equal(pushed.includes(safe), false, safe);
  }
});

test('the restore list is written before the first push and lists every branch', async () => {
  const world = fakeWorld(WORLD);
  await prune({ argv: ['--execute'], ...world.deps });
  assert.equal(world.events[0], 'restore');
  assert.equal(world.events.indexOf('restore') < world.events.indexOf('push'), true);
  const content = world.logs.find((l) => l.startsWith('CONTENT:')) ?? '';
  assert.match(content, new RegExp(`g1-squash\\t${sha(21)}\\tG1\\t1\\n`));
  assert.match(content, new RegExp(`g3-nopr\\t${sha(25)}\\tG3\\t-\\n`));
});

test('a failed restore write stops before any push', async () => {
  const world = fakeWorld({ ...WORLD, restoreFails: true });
  const code = await prune({ argv: ['--execute'], ...world.deps });
  assert.equal(code, 2);
  assert.equal(world.pushes().length, 0);
});

test('every delete carries the listed sha in its lease', async () => {
  const world = fakeWorld(WORLD);
  await prune({ argv: ['--execute'], ...world.deps });
  const leases = world.pushes().map((c) => c[2]);
  assert.deepEqual(leases.sort(), [
    `--force-with-lease=refs/heads/g1-ancestor:${sha(20)}`,
    `--force-with-lease=refs/heads/g1-squash:${sha(21)}`,
  ]);
});

test('a refused push is reported, the rest continue and the exit code is non-zero', async () => {
  const world = fakeWorld({ ...WORLD, refuse: ['g1-ancestor'] });
  const code = await prune({ argv: ['--execute'], ...world.deps });
  assert.equal(code, 1);
  assert.deepEqual(pushedBranches(world).sort(), ['g1-ancestor', 'g1-squash']);
  assert.ok(
    world.logs.some((l) => l.startsWith('REFUSED g1-ancestor') && l.includes('stale info')),
  );
  assert.ok(world.logs.some((l) => l.startsWith('deleted g1-squash')));
});

test('a tip missing from the local clone is not G1 by ancestry', async () => {
  const world = fakeWorld({ ...WORLD, missing: [sha(20)] });
  await prune({ argv: ['--execute'], ...world.deps });
  assert.equal(pushedBranches(world).includes('g1-ancestor'), false);
  assert.ok(world.logs.some((l) => l.includes('not in this clone')));
});

test('a failed pull request read stops the run before any push', async () => {
  const world = fakeWorld(WORLD);
  world.deps.fetchFn = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const code = await prune({ argv: ['--execute'], ...world.deps });
  assert.equal(code, 2);
  assert.equal(world.pushes().length, 0);
});

test('the token never reaches a git command line or the log', async () => {
  const world = fakeWorld(WORLD);
  await prune({ argv: ['--execute'], ...world.deps, env: { GITHUB_TOKEN: 'sekrit-token' } });
  assert.equal(JSON.stringify(world.calls).includes('sekrit-token'), false);
  assert.equal(world.logs.join('\n').includes('sekrit-token'), false);
});

test('a bad argument exits 2 without reading anything', async () => {
  const world = fakeWorld(WORLD);
  const code = await prune({ argv: ['--nope'], ...world.deps });
  assert.equal(code, 2);
  assert.equal(world.calls.length, 0);
});
