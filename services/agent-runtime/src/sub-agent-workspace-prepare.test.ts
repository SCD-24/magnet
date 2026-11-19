import type { PrepareSubAgentWorkspaceInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { frameAgentMessage } from './agent-message-frame.js';
import { WorkspaceRefused } from './sub-agent-workspace.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';
import { prepareSubAgentWorkspace, workspaceBase } from './sub-agent-workspace-prepare.js';

vi.mock('@magnet/db', () => ({
  withUserContext: (pool: { client: unknown }, _u: string, fn: (c: unknown) => unknown) =>
    fn(pool.client),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const SUB = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const CHILD = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const PLAN = '01HZY3N8V6Q2W4E5R7T9Y0ABCD';
const REPO = '~/code/app';
const BASE_SHA = 'a'.repeat(40);
const NO_BRANCH =
  'isolation: the plan has no branch yet; create the branch, record it with a plan update, then spawn again';
const BAD_BRANCH =
  "plan_task: the plan's branch is not a usable branch name; record a plain branch name on the plan first";
const RULES =
  ' Run every command with cwd inside it and write files only inside it: calls that start elsewhere are refused.';
const LIMITS =
  ' Starting programs, installing packages and desktop input are not available in a working folder, and a sub-agent you spawn needs a folder of its own.';
const COMMIT =
  ' Commit your work on that branch. Do not push it, do not switch branches and do not detach HEAD.';

/** The child's first text as prepareSubAgent builds it: the brief framed as untrusted data. */
const FRAMED = frameAgentMessage({
  ...{ senderAgentId: AGENT, hop: 0, text: 'build it' },
  kind: 'sub_agent_brief',
});

const input: PrepareSubAgentWorkspaceInput = {
  ...{ userId: USER, parentAgentId: AGENT, subAgentId: SUB, requestId: REQUEST },
  childInput: {
    ...{ taskId: CHILD, userId: USER, ownerAgentId: AGENT, threadId: REQUEST },
    ...{ sourceEventId: REQUEST, mode: 'normal', userText: FRAMED },
  },
};

/** A sub-agent row as prepareSubAgent writes one for an isolated spawn. */
const pendingRow = {
  ...{ id: SUB, agent_id: AGENT, isolation: 'workspace', workspace_state: 'pending' },
  ...{ workspace_path: null, workspace_kind: null, workspace_branch: null },
  ...{ workspace_repo: null, plan_id: null, plan_task_id: null },
};

interface Db {
  row?: object;
  branch?: string | null;
  updated?: number;
}

function client(db: Db) {
  const queries: [string, unknown[]][] = [];
  const query = vi.fn((text: string, params: unknown[] = []) => {
    queries.push([text, params]);
    let rows: unknown[] = [];
    if (text.includes('FROM runtime.sub_agent')) rows = db.row === undefined ? [] : [db.row];
    else if (text.includes('FROM runtime.plan')) rows = db.branch === undefined ? [] : [db];
    else if (text.includes('RETURNING id'))
      rows = Array.from({ length: db.updated ?? 1 }, () => ({ id: SUB }));
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  return { query, queries };
}

function activity(db: Db, prepare?: Mock<WorkspaceClient['prepare']>) {
  const c = client(db);
  const workspaces = prepare === undefined ? {} : { workspaces: { prepare, finish: vi.fn() } };
  const run = prepareSubAgentWorkspace({
    pool: { client: c } as unknown as pg.Pool,
    ...workspaces,
  });
  const ran = (part: string) => c.queries.filter((q) => q[0].includes(part)).map((q) => q[1]);
  return { run: () => run(input), ran };
}

const made = (kind: 'worktree' | 'folder', branch = '', baseSha = '') =>
  vi.fn<WorkspaceClient['prepare']>(() =>
    Promise.resolve({ path: `/home/u/.sub-agents/${SUB.toLowerCase()}`, kind, branch, baseSha }),
  );

describe('workspaceBase', () => {
  const base = (call: object, branch?: string | null) => {
    const c = client({ branch });
    return workspaceBase(c as unknown as pg.PoolClient, call).then((b) => ({ b, c }));
  };
  const planTask = { plan: PLAN, task: 'n1-build' };

  it('starts from HEAD without reading a plan when no worktree for a plan task is wanted', async () => {
    for (const call of [
      {},
      { repo: REPO, isolation: 'none' as const, plan_task: planTask },
      { isolation: 'workspace' as const, plan_task: planTask },
      { repo: REPO },
    ]) {
      const { b, c } = await base(call, 'main');
      expect(b).toEqual({ baseRef: 'HEAD' });
      expect(c.queries).toEqual([]);
    }
  });

  it("starts a plan task's worktree from the plan's branch", async () => {
    const { b, c } = await base({ repo: REPO, plan_task: planTask }, 'feat/x-1');
    expect(b).toEqual({ baseRef: 'refs/heads/feat/x-1' });
    expect(c.queries).toEqual([['SELECT branch FROM runtime.plan WHERE id = $1', [PLAN]]]);
  });

  it('refuses a plan without a branch', async () => {
    for (const branch of [null, '', undefined]) {
      expect((await base({ repo: REPO, plan_task: planTask }, branch)).b).toBe(NO_BRANCH);
    }
  });

  it.each([
    'a b',
    'a\tb',
    'a\u0001b',
    'a..b',
    'a~b',
    'a^b',
    'a:b',
    'a?b',
    'a*b',
    'a[b',
    'a\\b',
    '-a',
    '/a',
  ])('refuses the branch %j before any VM call', async (branch) => {
    expect((await base({ repo: REPO, plan_task: planTask }, branch)).b).toBe(BAD_BRANCH);
  });
});

describe('prepareSubAgentWorkspace', () => {
  it('makes an empty folder from HEAD, records it ready and names it after the envelope', async () => {
    const prepare = made('folder');
    const a = activity({ row: pendingRow }, prepare);
    const res = await a.run();
    expect(prepare).toHaveBeenCalledWith({
      ...{ userId: USER, agentId: AGENT, subAgentId: SUB },
      ...{ baseRef: 'HEAD', requestId: REQUEST },
    });
    expect(a.ran('RETURNING id')).toEqual([
      [SUB, `/home/u/.sub-agents/${SUB.toLowerCase()}`, 'folder', null, null],
    ]);
    const line = `Your own working folder is /home/u/.sub-agents/${SUB.toLowerCase()}.`;
    expect(res).toEqual({
      status: 'ready',
      childInput: { ...input.childInput, userText: `${FRAMED}\n\n${line}${RULES}${LIMITS}` },
    });
  });

  it("makes a plan task's worktree from the plan's branch and names its repo and branch", async () => {
    const row = { ...pendingRow, workspace_repo: REPO, plan_id: PLAN, plan_task_id: 'n1-build' };
    const prepare = made('worktree', `sub/${SUB}`, BASE_SHA);
    const a = activity({ row, branch: 'feat/x' }, prepare);
    const res = await a.run();
    expect(prepare.mock.calls[0]?.[0]).toMatchObject({
      repoPath: REPO,
      baseRef: 'refs/heads/feat/x',
    });
    const path = `/home/u/.sub-agents/${SUB.toLowerCase()}`;
    expect(a.ran('RETURNING id')).toEqual([[SUB, path, 'worktree', `sub/${SUB}`, BASE_SHA]]);
    const line = `Your own working folder is ${path}, a git worktree of ${REPO} on branch sub/${SUB}.`;
    if (res.status !== 'ready') throw new Error(res.error);
    expect(res.childInput.userText).toBe(`${FRAMED}\n\n${line}${RULES}${COMMIT}${LIMITS}`);
  });

  it('answers a folder already made again from the row, without calling the VM', async () => {
    const path = `/home/u/.sub-agents/${SUB.toLowerCase()}`;
    const row = {
      ...{ ...pendingRow, workspace_state: 'ready', workspace_path: path },
      ...{ workspace_kind: 'worktree', workspace_branch: `sub/${SUB}`, workspace_repo: REPO },
    };
    const prepare = made('worktree');
    const res = await activity({ row }, prepare).run();
    expect(prepare).not.toHaveBeenCalled();
    if (res.status !== 'ready') throw new Error(res.error);
    expect(res.childInput.userText).toContain(`, a git worktree of ${REPO} on branch sub/${SUB}.`);
  });

  it.each([
    ['no row', undefined, 'workspace: unknown sub-agent'],
    ['another agent', { ...pendingRow, agent_id: SUB }, 'workspace: unknown sub-agent'],
    [
      'isolation none',
      { ...pendingRow, isolation: 'none', workspace_state: null },
      'workspace: unknown sub-agent',
    ],
    [
      'a failed folder',
      { ...pendingRow, workspace_state: 'failed' },
      'workspace: the working folder could not be made',
    ],
    [
      'an ended folder',
      { ...pendingRow, workspace_state: 'removed' },
      'workspace: the sub-agent ended before its folder was ready',
    ],
  ])('answers failed for %s without calling the VM', async (_w, row, error) => {
    const prepare = made('folder');
    const a = activity(row === undefined ? {} : { row }, prepare);
    expect(await a.run()).toEqual({ status: 'failed', error });
    expect(prepare).not.toHaveBeenCalled();
    expect(a.ran('UPDATE')).toEqual([]);
  });

  it('answers failed without a workspace client', async () => {
    expect(await activity({ row: pendingRow }).run()).toEqual({
      status: 'failed',
      error: 'workspace: not available',
    });
  });

  it.each([
    ['workspace_no_git', 'workspace: the repo is not a git repository'],
    [
      'workspace_git_failed',
      'workspace: git could not make the worktree; check that the base branch exists',
    ],
    ['vm_image_outdated', 'workspace: restart the computer to update it, then spawn again'],
    ['workspace_refused', 'workspace: the working folder could not be made'],
    ['workspace_target_missing', 'workspace: the working folder could not be made'],
    ['workspace_timed_out', 'workspace: the working folder could not be made'],
  ])('marks a %s refusal failed with its fixed text, never the VM message', async (code, error) => {
    const prepare = vi.fn<WorkspaceClient['prepare']>(() =>
      Promise.reject(new WorkspaceRefused(code)),
    );
    const a = activity({ row: pendingRow }, prepare);
    expect(await a.run()).toEqual({ status: 'failed', error });
    expect(a.ran("SET workspace_state = 'failed'")).toEqual([[SUB]]);
    expect(a.ran('RETURNING id')).toEqual([]);
  });

  it('answers failed and starts no child when the sub-agent ended while the VM worked', async () => {
    const a = activity({ row: pendingRow, updated: 0 }, made('folder'));
    expect(await a.run()).toEqual({
      status: 'failed',
      error: 'workspace: the sub-agent ended before its folder was ready',
    });
  });

  it('rethrows any other VM error and stores nothing, so Temporal retries', async () => {
    const prepare = vi.fn<WorkspaceClient['prepare']>(() =>
      Promise.reject(new Error('unavailable')),
    );
    const a = activity({ row: pendingRow }, prepare);
    await expect(a.run()).rejects.toThrow('unavailable');
    expect(a.ran('UPDATE')).toEqual([]);
  });

  it('marks the folder failed without a VM call when the plan has lost its branch', async () => {
    const row = { ...pendingRow, workspace_repo: REPO, plan_id: PLAN, plan_task_id: 'n1-build' };
    const prepare = made('worktree');
    const a = activity({ row, branch: null }, prepare);
    expect(await a.run()).toEqual({ status: 'failed', error: NO_BRANCH });
    expect(prepare).not.toHaveBeenCalled();
    expect(a.ran("SET workspace_state = 'failed'")).toEqual([[SUB]]);
  });
});
