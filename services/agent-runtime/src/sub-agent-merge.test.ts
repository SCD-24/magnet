import { readFileSync } from 'node:fs';
import type { MergeSubAgentWorkspacesInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { mergeSubAgentWorkspaces } from './sub-agent-merge.js';
import { WorkspaceRefused } from './sub-agent-workspace.js';
import type { WorkspaceClient, WorkspaceMergeAnswer } from './sub-agent-workspace.js';

const USER = '01K9Z0000000000000000000A1';
const AGENT = '01K9AGENT00000000000000001';
const PLAN = '01K9PLAN000000000000000001';
const PLAN_2 = '01K9PLAN000000000000000002';
const REPO = '~/code/app';
const SHA = 'a'.repeat(40);
const TARGET_SHA = 'b'.repeat(40);

const input: MergeSubAgentWorkspacesInput = {
  ...{ userId: USER, taskId: '01K9TASK000000000000000001', parentAgentId: AGENT },
  subAgentIds: ['S1', 'S2', 'S3'],
  requestId: '01K9RQ00000000000000000001',
};

/** A candidate row as SELECT_CANDIDATES returns it. */
interface Row {
  id: string;
  plan_id: string;
  workspace_repo: string | null;
  workspace_branch: string | null;
  workspace_path: string | null;
  workspace_head_sha: string | null;
  created_at: Date;
  plan_branch: string;
  wave: number;
  position: number;
}

const row = (id: string, over: Partial<Row> = {}): Row => ({
  ...{ id, plan_id: PLAN, workspace_repo: REPO, workspace_branch: `sub/${id.toLowerCase()}` },
  ...{ workspace_path: `/home/agent/.sub-agents/${id.toLowerCase()}`, workspace_head_sha: SHA },
  ...{ created_at: new Date('2026-11-20T10:00:00Z'), plan_branch: 'feat/plan', wave: 1 },
  position: 1,
  ...over,
});

/** A pool whose transactions answer the round's plans and the candidates, recording updates. */
function fakePool(rows: Row[], plans: string[] = [...new Set(rows.map((r) => r.plan_id))]) {
  const updates: unknown[][] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('SELECT DISTINCT plan_id'))
      return { rows: plans.map((p) => ({ plan_id: p })) };
    if (sql.includes('FROM runtime.sub_agent s')) return { rows };
    if (sql.startsWith('UPDATE')) updates.push(params ?? []);
    return { rows: [], rowCount: 1 };
  });
  const pool = { connect: async () => ({ query, release: () => undefined }) };
  return { pool: pool as unknown as pg.Pool, updates, query };
}

type Merge = NonNullable<WorkspaceClient['merge']>;

/** An answer naming every branch with `outcome`. */
const answer =
  (outcome: WorkspaceMergeAnswer['results'][number]['outcome'] = 'merged', target = 'updated') =>
  async (req: Parameters<Merge>[0]): Promise<WorkspaceMergeAnswer> => ({
    target: target as WorkspaceMergeAnswer['target'],
    headSha: TARGET_SHA,
    results: req.branches.map((b) => ({
      ...{ subAgentId: b.subAgentId, outcome, conflictFiles: [] },
      truncated: false,
    })),
  });

function run(rows: Row[], merge: Merge = answer(), at = input) {
  const db = fakePool(rows);
  const spy = vi.fn(merge);
  const workspaces = { prepare: vi.fn(), finish: vi.fn(), merge: spy };
  const res = mergeSubAgentWorkspaces({ pool: db.pool, workspaces })(at);
  return { res, spy, ...db };
}

const noteOf = async (r: ReturnType<typeof run>, id: string) =>
  (await r.res).notes.find((n) => n.subAgentId === id)?.note;

const GIT_FAILED = (id: string) =>
  `Not merged: git could not merge branch sub/${id.toLowerCase()}; it is kept.`;

describe('mergeSubAgentWorkspaces: nothing to merge', () => {
  it('makes no call without a client, without merge or without a plan in the round', async () => {
    const db = fakePool([row('S1')]);
    expect(await mergeSubAgentWorkspaces({ pool: db.pool })(input)).toEqual({
      notes: [],
      extra: '',
    });
    const noMerge = { prepare: vi.fn(), finish: vi.fn() };
    const res = await mergeSubAgentWorkspaces({ pool: db.pool, workspaces: noMerge })(input);
    expect(res).toEqual({ notes: [], extra: '' });
    expect(db.query).not.toHaveBeenCalled();

    const none = fakePool([row('S1')], []);
    const merge = vi.fn(answer());
    const client = { prepare: vi.fn(), finish: vi.fn(), merge };
    expect(await mergeSubAgentWorkspaces({ pool: none.pool, workspaces: client })(input)).toEqual({
      notes: [],
      extra: '',
    });
    expect(merge).not.toHaveBeenCalled();
  });

  it('makes no call when the plans have no candidate', async () => {
    const r = run([]);
    expect(await r.res).toEqual({ notes: [], extra: '' });
    expect(r.spy).not.toHaveBeenCalled();
  });
});

describe('mergeSubAgentWorkspaces: the repo rule', () => {
  const vectors = JSON.parse(
    readFileSync(
      new URL('../../../packages/runtime-contracts/src/spawn-repo.vectors.json', import.meta.url),
      'utf8',
    ),
  ) as { repo: string; ok: boolean; why: string }[];

  it('sends a repo that follows the rule and never one that does not, over every vector', async () => {
    expect(vectors.length).toBeGreaterThan(0);
    for (const { repo, ok, why } of vectors) {
      const r = run([row('S1', { workspace_repo: repo })]);
      const note = await noteOf(r, 'S1');
      if (ok) {
        expect(r.spy.mock.calls[0]?.[0].repoPath, why).toBe(repo);
        expect(note, why).toMatch(/^Merged: /);
      } else {
        expect(r.spy, why).not.toHaveBeenCalled();
        expect(note, why).toBe(GIT_FAILED('S1'));
        expect(r.updates, why).toEqual([]);
      }
    }
  });
});

describe('mergeSubAgentWorkspaces: calls', () => {
  const rows = [
    row('S3', { wave: 2, position: 1 }),
    row('S2', { position: 2 }),
    row('S1b', { created_at: new Date('2026-11-20T11:00:00Z') }),
    row('S1', {}),
    row('S4', { workspace_repo: '~/code/lib' }),
    row('S5', { plan_id: PLAN_2, plan_branch: 'feat/two' }),
  ];

  it('makes one call per plan and repository, each in task order with its stored head', async () => {
    const r = run([...rows, row('S6', { workspace_head_sha: null, wave: 3 })]);
    await r.res;
    const calls = r.spy.mock.calls.map(([req]) => req);
    expect(calls).toHaveLength(3);
    const main = calls.find((c) => c.repoPath === REPO && c.targetBranch === 'feat/plan');
    expect(main?.branches).toEqual([
      { subAgentId: 'S1', headSha: SHA },
      { subAgentId: 'S1b', headSha: SHA },
      { subAgentId: 'S2', headSha: SHA },
      { subAgentId: 'S3', headSha: SHA },
      { subAgentId: 'S6', headSha: '' },
    ]);
    expect(main).toMatchObject({ userId: USER, agentId: AGENT });
    expect(calls.map((c) => c.targetBranch).sort()).toEqual(['feat/plan', 'feat/plan', 'feat/two']);
  });

  const idsOf = async (r: ReturnType<typeof run>) => {
    await r.res;
    return new Map(
      r.spy.mock.calls.map(([req]) => [`${req.targetBranch} ${req.repoPath}`, req.requestId]),
    );
  };

  it('builds the request id from the plan and the repository, never the position', async () => {
    const all = await idsOf(run(rows));
    const reversed = await idsOf(run([...rows].reverse()));
    const fewer = await idsOf(run(rows.slice(2)));
    expect(reversed).toEqual(all);
    for (const [key, id] of fewer) expect(all.get(key)).toBe(id);
    expect(new Set(all.values()).size).toBe(3);
    for (const id of all.values()) expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    const other = await idsOf(run(rows, answer(), { ...input, requestId: 'another' }));
    for (const [key, id] of other) expect(all.get(key)).not.toBe(id);
  });
});

describe('mergeSubAgentWorkspaces: outcomes', () => {
  const withOutcomes =
    (outcomes: Record<string, WorkspaceMergeAnswer['results'][number]['outcome']>): Merge =>
    async (req) => ({
      ...{ target: 'updated', headSha: TARGET_SHA },
      results: req.branches.map((b) => ({
        ...{ subAgentId: b.subAgentId, outcome: outcomes[b.subAgentId] ?? 'failed' },
        ...{ conflictFiles: ['src/a.ts', 'src/b.ts'], truncated: false },
      })),
    });

  it('stores merged, conflict and uncommitted on kept rows and leaves the others kept', async () => {
    const ids = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'];
    const outcomes: Record<string, WorkspaceMergeAnswer['results'][number]['outcome']> = {
      ...{ S1: 'merged', S2: 'conflict', S3: 'uncommitted' },
      ...{ S4: 'missing', S5: 'failed', S6: 'skipped' },
    };
    const r = run(
      ids.map((id, i) => row(id, { position: i })),
      withOutcomes(outcomes),
      { ...input, subAgentIds: ids },
    );
    expect(await noteOf(r, 'S1')).toBe(
      'Merged: branch sub/s1 is now part of feat/plan; its folder and branch were removed.',
    );
    expect(await noteOf(r, 'S2')).toBe(
      'Not merged: branch sub/s2 conflicts with feat/plan in src/a.ts, src/b.ts. The branch and the folder /home/agent/.sub-agents/s2 are kept. Spawn the task again, or block and start the task to take it over and merge it yourself.',
    );
    expect(await noteOf(r, 'S3')).toBe(
      'Not merged: the folder /home/agent/.sub-agents/s3 holds uncommitted changes or is not on its own branch (a detached HEAD); nothing was deleted. Spawn the task again, or block and start the task to take it over and merge it yourself.',
    );
    for (const id of ['S4', 'S5', 'S6']) expect(await noteOf(r, id)).toBe(GIT_FAILED(id));
    expect(r.updates).toEqual([
      ['S1', 'merged', TARGET_SHA],
      ['S2', 'conflict', TARGET_SHA],
      ['S3', 'uncommitted', TARGET_SHA],
    ]);
  });

  it('changes no row on a busy target and says what to commit', async () => {
    const r = run([row('S1')], answer('skipped', 'busy'));
    expect(await noteOf(r, 'S1')).toBe(
      'Not merged yet: ~/code/app has uncommitted changes on feat/plan. Commit them; the branch sub/s1 is merged after your next round of sub-agents, or take the task over.',
    );
    expect(r.updates).toEqual([]);
  });

  it('merges a branch an earlier round left kept and names it in extra', async () => {
    const r = run([row('S1'), row('OLD', { position: 0 })]);
    const res = await r.res;
    expect(res.notes.map((n) => n.subAgentId)).toEqual(['S1']);
    expect(res.extra).toBe('Also merged now, from earlier rounds: sub/old.');
    expect(r.spy.mock.calls[0]?.[0].branches.map((b) => b.subAgentId)).toEqual(['OLD', 'S1']);
  });

  it('cleans and caps a hostile plan branch and hostile conflict file names', async () => {
    const files = [
      `${'é'.repeat(250)}`,
      'a b\n`$(x)`',
      ...Array.from({ length: 30 }, (_, i) => `f${i}`),
    ];
    const merge: Merge = async () => ({
      ...{ target: 'unchanged', headSha: TARGET_SHA },
      results: [{ subAgentId: 'S1', outcome: 'conflict', conflictFiles: files, truncated: false }],
    });
    const note =
      (await noteOf(run([row('S1', { plan_branch: 'x;rm -rf ~‮' })], merge), 'S1')) ?? '';
    expect(note).toContain('conflicts with x?rm?-rf??? in ');
    expect(note).toContain(`in ${'?'.repeat(200)}, a?b????x??, f0,`);
    expect(note).toContain(', f17, and more. The branch');
    expect(note).not.toContain('f18');
  });

  it('says more when the VM cut the conflict list short', async () => {
    const merge: Merge = async () => ({
      ...{ target: 'unchanged', headSha: '' },
      results: [{ subAgentId: 'S1', outcome: 'conflict', conflictFiles: ['a'], truncated: true }],
    });
    expect(await noteOf(run([row('S1')], merge), 'S1')).toContain(' in a, and more.');
  });
});

describe('mergeSubAgentWorkspaces: failures', () => {
  it('gives a refused group a fixed line and changes no row', async () => {
    const refuse =
      (code: string): Merge =>
      () =>
        Promise.reject(new WorkspaceRefused(code));
    const busy = run([row('S1')], refuse('vm_not_running'));
    expect(await noteOf(busy, 'S1')).toBe(
      'Not merged: the computer could not merge now (vm_not_running); the branches are kept.',
    );
    const driver = run([row('S1')], refuse('workspace_refused'));
    expect(await noteOf(driver, 'S1')).toBe(
      "Not merged: the repository's git config names a merge driver or a filter that magnet does not run; the branches are kept. Merge them yourself.",
    );
    expect([...busy.updates, ...driver.updates]).toEqual([]);
  });

  it('rethrows any other error and records nothing, so Temporal retries', async () => {
    const error = new Error('socket hang up');
    const r = run([row('S1'), row('S2', { workspace_repo: '~/other' })], async (req) => {
      if (req.repoPath === '~/other') throw error;
      return answer()(req);
    });
    await expect(r.res).rejects.toBe(error);
    expect(r.updates).toEqual([]);
  });
});
