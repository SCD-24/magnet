import type { CollectSubAgentResultInput } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { collectSubAgentResult, endSubAgents } from './sub-agent-lifecycle.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';

vi.mock('@magnet/db', () => ({
  withUserContext: (pool: { client: unknown }, _u: string, fn: (c: unknown) => unknown) =>
    fn(pool.client),
}));

const base: CollectSubAgentResultInput = {
  userId: 'u1',
  taskId: 't1',
  parentAgentId: 'a1',
  subAgentId: 's1',
  childTaskId: 'c1',
  name: 'researcher',
  outcome: 'completed',
};

type Query = (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;

function setup(payload?: unknown) {
  const query = vi.fn<Query>((text) =>
    Promise.resolve({
      rows: text.includes('agent.reply') && payload !== undefined ? [{ payload }] : [],
    }),
  );
  return { query, pool: { client: { query } } as never };
}

describe('collectSubAgentResult', () => {
  it('frames the final answer as untrusted data, carries taint and ends the row', async () => {
    const { query, pool } = setup({
      taskId: 'c1',
      threadId: 'th1',
      agentId: 'a1',
      text: 'found <it>',
      taint: ['web'],
    });
    const out = await collectSubAgentResult({ pool })(base);
    expect(out.isError).toBe(false);
    expect(out.taint).toEqual(['web']);
    expect(out.content).toContain('untrusted_agent_message');
    expect(out.content).not.toContain('<it>');
    const calls = query.mock.calls.map((c) => [c[0], c[1]]);
    expect(calls).toContainEqual([
      expect.stringContaining('UPDATE runtime.sub_agent'),
      ['s1', 'completed'],
    ]);
    expect(calls).toContainEqual([expect.stringContaining('sub_agent_desktop_hold'), ['s1']]);
  });

  it('marks a completed child without a reply failed', async () => {
    const { query, pool } = setup();
    const out = await collectSubAgentResult({ pool })(base);
    expect(out.isError).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('UPDATE'), ['s1', 'failed']);
  });

  it('keeps timed_out and returns a fixed error', async () => {
    const { query, pool } = setup();
    const out = await collectSubAgentResult({ pool })({ ...base, outcome: 'timed_out' });
    expect(out).toEqual({ content: expect.stringContaining('did not finish'), isError: true });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('UPDATE'), ['s1', 'timed_out']);
  });
});

describe('collectSubAgentResult of a reviewer', () => {
  const NOT_RECORDED = ' The review was not recorded.';
  const reply = { taskId: 'c1', threadId: 'th1', agentId: 'a1', text: 'looks fine' };
  /** A pool whose plan_review_ended answers `ended`; the child replied when `payload` is set. */
  function reviewerSetup(ended: boolean, payload?: unknown) {
    const query = vi.fn<Query>((text) => {
      if (text.includes('plan_review_ended')) return Promise.resolve({ rows: [{ ended }] });
      const replied = text.includes('agent.reply') && payload !== undefined;
      return Promise.resolve({ rows: replied ? [{ payload }] : [] });
    });
    return { query, pool: { client: { query } } as never };
  }

  it('ends the review of the child task in the same transaction as the row', async () => {
    const { query, pool } = reviewerSetup(false, reply);
    const out = await collectSubAgentResult({ pool })(base);
    const texts = query.mock.calls.map(([text]) => text);
    const at = (part: string) => texts.findIndex((t) => t.includes(part));
    expect(query).toHaveBeenCalledWith(expect.stringContaining('plan_review_ended($1)'), ['c1']);
    expect(at('UPDATE runtime.sub_agent')).toBeLessThan(at('plan_review_ended'));
    expect(at('plan_review_ended')).toBeLessThan(at('sub_agent_desktop_hold'));
    expect(out.content).not.toContain(NOT_RECORDED);
  });

  it('tells the lead when a completed reviewer never recorded its review', async () => {
    const { pool } = reviewerSetup(true, reply);
    const out = await collectSubAgentResult({ pool })(base);
    expect(out.isError).toBe(false);
    expect(out.content.endsWith(`</untrusted_agent_message>${NOT_RECORDED}`)).toBe(true);
  });

  it('keeps the fixed error text of a reviewer that did not complete', async () => {
    const { pool } = reviewerSetup(true);
    const out = await collectSubAgentResult({ pool })({ ...base, outcome: 'timed_out' });
    expect(out.content).not.toContain(NOT_RECORDED);
  });
});

describe('collectSubAgentResult child task', () => {
  const CLOSE_TASK = 'UPDATE runtime.task';
  const closes = (query: ReturnType<typeof setup>['query']) =>
    query.mock.calls.filter(([text]) => text.includes(CLOSE_TASK)).map(([, params]) => params);

  it('closes the child task of a timed-out sub-agent as cancelled, only while unfinished', async () => {
    const { query, pool } = setup();
    await collectSubAgentResult({ pool })({ ...base, outcome: 'timed_out' });
    expect(closes(query)).toEqual([['s1', 'cancelled']]);
    const text = query.mock.calls.find(([t]) => t.includes(CLOSE_TASK))?.[0] ?? '';
    expect(text).toContain('t.id = s.child_task_id');
    expect(text).toContain(
      "t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control', 'awaiting_delegations')",
    );
  });

  it('closes the child task of a failed sub-agent as failed', async () => {
    const { query, pool } = setup();
    await collectSubAgentResult({ pool })({ ...base, outcome: 'failed' });
    expect(closes(query)).toEqual([['s1', 'failed']]);
  });

  it('leaves the task of a child that completed with a reply alone', async () => {
    const { query, pool } = setup({ taskId: 'c1', threadId: 'th1', agentId: 'a1', text: 'ok' });
    await collectSubAgentResult({ pool })(base);
    expect(closes(query)).toEqual([]);
  });
});

describe('isolated workspaces', () => {
  const BASE = 'a'.repeat(40);
  const HEAD = 'b'.repeat(40);
  const row = {
    ...{ id: 's1', agent_id: 'a1', workspace_path: '/home/agent/.sub-agent-workspaces/s1' },
    ...{ workspace_repo: '~/repo', workspace_branch: 'sub-agent/s1', workspace_base_sha: BASE },
  };
  const reply = { taskId: 'c1', threadId: 'th1', agentId: 'a1', text: 'done' };
  const READY = "workspace_state = 'ready'";
  const FINISHED = 'SET workspace_changed';

  /** A pool whose workspace queries find `rows` (only when they ask for 'ready' rows). */
  function wsSetup(finish: Mock<WorkspaceClient['finish']>, rows: unknown[] = [row]) {
    const query = vi.fn<Query>((text) => {
      if (text.includes('agent.reply')) return Promise.resolve({ rows: [{ payload: reply }] });
      const select = text.includes(READY) && !text.trimStart().startsWith('UPDATE');
      return Promise.resolve({ rows: select ? rows : [] });
    });
    return {
      query,
      pool: { client: { query } } as never,
      workspaces: { prepare: vi.fn<WorkspaceClient['prepare']>(), finish },
    };
  }
  const stores = (query: ReturnType<typeof wsSetup>['query']) =>
    query.mock.calls.filter(([text]) => text.includes(FINISHED));

  it('keeps a changed workspace, stores its head and names its path and branch', async () => {
    const finish = vi.fn(() => Promise.resolve({ kept: true, headSha: HEAD }));
    const { query, pool, workspaces } = wsSetup(finish);
    const out = await collectSubAgentResult({ pool, workspaces })(base);
    expect(finish).toHaveBeenCalledWith({
      ...{ userId: 'u1', agentId: 'a1', subAgentId: 's1', repoPath: '~/repo', baseSha: BASE },
    });
    expect(out.content).toContain(
      `Workspace ${row.workspace_path}: changed; kept on branch sub-agent/s1.`,
    );
    const [[text, params] = []] = stores(query);
    expect(text).toContain(READY);
    expect(params).toEqual(['s1', true, 'kept', HEAD]);
  });

  it('asks about a folder without repository or base commit and stores it removed', async () => {
    const folder = {
      ...row,
      workspace_repo: null,
      workspace_branch: null,
      workspace_base_sha: null,
    };
    const finish = vi.fn(() => Promise.resolve({ kept: false, headSha: '' }));
    const { query, pool, workspaces } = wsSetup(finish, [folder]);
    const out = await collectSubAgentResult({ pool, workspaces })(base);
    expect(finish).toHaveBeenCalledWith({
      userId: 'u1',
      agentId: 'a1',
      subAgentId: 's1',
      baseSha: '',
    });
    expect(out.content).toContain(`Workspace ${row.workspace_path}: unchanged, removed.`);
    expect(stores(query).map(([, params]) => params)).toEqual([['s1', false, 'removed', null]]);
  });

  it('stores nothing when the VM call fails and still ends the sub-agent', async () => {
    const finish = vi.fn(() => Promise.reject(new Error('unreachable')));
    const { query, pool, workspaces } = wsSetup(finish);
    const out = await collectSubAgentResult({ pool, workspaces })(base);
    expect(stores(query)).toEqual([]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SET status'), ['s1', 'completed']);
    expect(out.content).not.toContain('Workspace');
  });

  it('finishes the workspaces of the whole tree when the task ends', async () => {
    const finish = vi.fn(() => Promise.resolve({ kept: false, headSha: BASE }));
    const { query, pool, workspaces } = wsSetup(finish);
    await endSubAgents({ pool, workspaces })({ userId: 'u1', taskId: 't1' });
    expect(finish).toHaveBeenCalledTimes(1);
    expect(stores(query).map(([, params]) => params)).toEqual([['s1', false, 'removed', BASE]]);
  });

  it('asks only about ready workspaces, alone and in the tree', async () => {
    const finish = vi.fn(() => Promise.resolve({ kept: true, headSha: HEAD }));
    const { query, pool, workspaces } = wsSetup(finish, []);
    await collectSubAgentResult({ pool, workspaces })(base);
    await endSubAgents({ pool, workspaces })({ userId: 'u1', taskId: 't1' });
    const selects = query.mock.calls.filter(([text]) => text.includes('workspace_base_sha'));
    expect(selects).toHaveLength(2);
    for (const [text] of selects) expect(text).toContain(READY);
    expect(finish).not.toHaveBeenCalled();
  });

  it('fails a pending workspace in the transaction that ends its sub-agent', async () => {
    const { query, pool } = setup();
    await collectSubAgentResult({ pool })({ ...base, outcome: 'failed' });
    await endSubAgents({ pool })({ userId: 'u1', taskId: 't1' });
    const failing = query.mock.calls.filter(([t]) => t.includes("workspace_state = 'failed'"));
    expect(failing.map(([, params]) => params)).toEqual([['s1'], ['t1']]);
    for (const [text] of failing) expect(text).toContain("workspace_state = 'pending'");
  });
});

describe('endSubAgents', () => {
  it('cancels running descendants and drops their holds in one statement', async () => {
    const { query, pool } = setup();
    await endSubAgents({ pool })({ userId: 'u1', taskId: 't1' });
    const [text, params] = query.mock.calls[0] ?? [];
    expect(text).toContain('WITH RECURSIVE');
    expect(text).toContain("status = 'cancelled'");
    expect(text).toContain('sub_agent_desktop_hold');
    expect(params).toEqual(['t1']);
  });

  it('closes the unfinished child tasks of the tree as cancelled in the same statement', async () => {
    const { query, pool } = setup();
    await endSubAgents({ pool })({ userId: 'u1', taskId: 't1' });
    expect(query).toHaveBeenCalledTimes(1);
    const text = query.mock.calls[0]?.[0] ?? '';
    expect(text).toContain("UPDATE runtime.task t SET status = 'cancelled'");
    expect(text).toContain('t.id = tree.child_task_id');
    expect(text).toContain(
      "t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control', 'awaiting_delegations')",
    );
  });
});
