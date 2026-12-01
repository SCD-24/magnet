import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { collectSubAgentResult, endSubAgents } from './sub-agent-lifecycle.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
// Every transaction this file opens takes the migration lock first, so it never runs beside one.
const MIGRATION_LOCK_KEY = 7_421_001;
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

/** One sub-agent to seed: its child task's status, its own status and the task that spawned it. */
interface Seed {
  taskStatus: string;
  subStatus: string;
  parentTaskId: string;
  rootTaskId: string;
  depth?: number;
}

describe.skipIf(!DATABASE_URL)('sub-agent lifecycle against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const deps = { pool: runtime };

  /** Run `fn` as the user in a committed transaction that takes the migration lock first. */
  const tx = <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, userId, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });

  beforeAll(async () => {
    await tx(admin, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `subagent-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /** A task of the agent as the runtime writes one; `parent` makes it a sub-agent's child task. */
  const insertTask = (c: pg.PoolClient, id: string, status: string, parent: string | null) =>
    c.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
          source_event_id, requested_by, hop, correlation_id, parent_task_id)
       VALUES ($1, $2, 'Complete a task delegated by agent', $3, $4, $5, 'normal', $6, $7, $8, 0, NULL, $9)`,
      [
        ...[id, agentId, status, `task-${id}`, userId, parent === null ? 0 : 1, ulid()],
        ...[parent === null ? 'user' : `agent:${agentId}`, parent],
      ],
    );

  const newTask = async (status: string): Promise<string> => {
    const id = ulid();
    await tx(runtime, (c) => insertTask(c, id, status, null));
    return id;
  };

  /** Seed a child task and its sub_agent row in one transaction, as prepareSubAgent does. */
  const spawn = async (seed: Seed): Promise<{ subAgentId: string; childTaskId: string }> => {
    const ids = { subAgentId: ulid(), childTaskId: ulid() };
    await tx(runtime, async (c) => {
      await insertTask(c, ids.childTaskId, seed.taskStatus, seed.parentTaskId);
      await c.query(
        `INSERT INTO runtime.sub_agent
           (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name, brief,
            tools_ceiling, skills, status, ended_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'researcher', 'do the work', '[]', '[]', $8,
           CASE WHEN $8 = 'running' THEN NULL ELSE now() END)`,
        [
          ...[ids.subAgentId, userId, agentId, seed.parentTaskId, seed.rootTaskId],
          ...[ids.childTaskId, seed.depth ?? 1, seed.subStatus],
        ],
      );
    });
    return ids;
  };

  /** Give the sub-agent the desktop of its root task (the Guard's policy.claim_desktop writes it). */
  const hold = (rootTaskId: string, subAgentId: string) =>
    tx(admin, (c) =>
      c.query(
        'INSERT INTO runtime.sub_agent_desktop_hold (root_task_id, sub_agent_id, user_id) VALUES ($1, $2, $3)',
        [rootTaskId, subAgentId, userId],
      ),
    );

  const read = <T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T[]> =>
    tx(runtime, async (c) => (await c.query<T>(sql, params)).rows);

  const taskStatus = async (id: string): Promise<string | undefined> =>
    (await read<{ status: string }>('SELECT status FROM runtime.task WHERE id = $1', [id]))[0]
      ?.status;

  const subAgent = async (id: string) =>
    (
      await read<{ status: string; ended: boolean }>(
        'SELECT status, ended_at IS NOT NULL AS ended FROM runtime.sub_agent WHERE id = $1',
        [id],
      )
    )[0];

  const holders = async (rootTaskId: string): Promise<string[]> =>
    (
      await read<{ sub_agent_id: string }>(
        'SELECT sub_agent_id FROM runtime.sub_agent_desktop_hold WHERE root_task_id = $1',
        [rootTaskId],
      )
    ).map((r) => r.sub_agent_id);

  /** Give a sub-agent its own folder in `state`, as a spawn records one (a pending one has no path). */
  const isolate = (subAgentId: string, state: 'pending' | 'ready') =>
    tx(runtime, (c) =>
      c.query(
        `UPDATE runtime.sub_agent SET isolation = 'workspace', workspace_state = $2,
           workspace_repo = '~/repo', workspace_kind = 'worktree', workspace_base_sha = $3,
           workspace_path = CASE WHEN $2 = 'ready' THEN '/home/agent/.sub-agent-workspaces/' || id END,
           workspace_branch = CASE WHEN $2 = 'ready' THEN 'sub-agent/' || id END
         WHERE id = $1`,
        [subAgentId, state, BASE_SHA],
      ),
    );

  const workspace = async (id: string) =>
    (
      await read<{ state: string; head: string | null; changed: boolean | null }>(
        `SELECT workspace_state AS state, workspace_head_sha AS head, workspace_changed AS changed
         FROM runtime.sub_agent WHERE id = $1`,
        [id],
      )
    )[0];

  const collectInput = (
    parent: string,
    s: { subAgentId: string; childTaskId: string },
    outcome: 'completed' | 'failed' | 'timed_out',
  ) => ({
    ...{ userId, taskId: parent, parentAgentId: agentId, name: 'researcher', outcome },
    ...s,
  });

  it(
    'endSubAgents cancels the whole tree, closes its unfinished child tasks and drops its hold',
    async () => {
      const root = await newTask('running');
      const of = (taskStatus: string, subStatus: string, parentTaskId = root, depth = 1) =>
        spawn({ taskStatus, subStatus, parentTaskId, rootTaskId: root, depth });
      const queued = await of('queued', 'running');
      const running = await of('running', 'running');
      const approving = await of('awaiting_approval', 'running');
      const waiting = await of('awaiting_delegations', 'running');
      const done = await of('done', 'completed');
      const failed = await of('failed', 'failed');
      // Ended earlier without its task being closed (a collect that ran before this fix).
      const stale = await of('running', 'timed_out');
      const grandchild = await of('awaiting_control', 'running', waiting.childTaskId, 2);
      const doneGrandchild = await of('done', 'completed', waiting.childTaskId, 2);
      await hold(root, grandchild.subAgentId);
      // Another task's tree, which must not be touched.
      const other = await newTask('running');
      const foreign = await spawn({
        ...{ taskStatus: 'running', subStatus: 'running', parentTaskId: other, rootTaskId: other },
      });
      await hold(other, foreign.subAgentId);

      const end = endSubAgents(deps);
      await end({ userId, taskId: root });
      // Idempotent: Temporal may run the activity again.
      await end({ userId, taskId: root });

      for (const s of [queued, running, approving, waiting, grandchild]) {
        expect(await subAgent(s.subAgentId)).toEqual({ status: 'cancelled', ended: true });
        expect(await taskStatus(s.childTaskId)).toBe('cancelled');
      }
      expect(await taskStatus(stale.childTaskId)).toBe('cancelled');
      expect((await subAgent(stale.subAgentId))?.status).toBe('timed_out');
      for (const s of [done, doneGrandchild]) {
        expect((await subAgent(s.subAgentId))?.status).toBe('completed');
        expect(await taskStatus(s.childTaskId)).toBe('done');
      }
      expect((await subAgent(failed.subAgentId))?.status).toBe('failed');
      expect(await taskStatus(failed.childTaskId)).toBe('failed');
      expect(await taskStatus(root)).toBe('running');
      expect(await holders(root)).toEqual([]);

      expect(await subAgent(foreign.subAgentId)).toEqual({ status: 'running', ended: false });
      expect(await taskStatus(foreign.childTaskId)).toBe('running');
      expect(await holders(other)).toEqual([foreign.subAgentId]);
    },
    TIMEOUT_MS,
  );

  it(
    'collect closes the child task of a sub-agent that timed out or failed, never a finished one',
    async () => {
      const root = await newTask('running');
      const of = (taskStatus: string) =>
        spawn({ taskStatus, subStatus: 'running', parentTaskId: root, rootTaskId: root });
      const late = await of('awaiting_approval');
      const neverStarted = await of('queued');
      const selfFailed = await of('failed');
      const silent = await of('done');
      const sibling = await of('running');
      await hold(root, late.subAgentId);
      const collect = collectSubAgentResult(deps);

      const timedOut = await collect(collectInput(root, late, 'timed_out'));
      expect(timedOut.isError).toBe(true);
      expect(await subAgent(late.subAgentId)).toEqual({ status: 'timed_out', ended: true });
      expect(await taskStatus(late.childTaskId)).toBe('cancelled');
      expect(await holders(root)).toEqual([]);

      await collect(collectInput(root, neverStarted, 'failed'));
      expect(await subAgent(neverStarted.subAgentId)).toEqual({ status: 'failed', ended: true });
      expect(await taskStatus(neverStarted.childTaskId)).toBe('failed');

      await collect(collectInput(root, selfFailed, 'failed'));
      expect(await taskStatus(selfFailed.childTaskId)).toBe('failed');

      // Completed without a reply: the sub-agent is recorded failed, its finished task stays done.
      await collect(collectInput(root, silent, 'completed'));
      expect((await subAgent(silent.subAgentId))?.status).toBe('failed');
      expect(await taskStatus(silent.childTaskId)).toBe('done');

      expect(await subAgent(sibling.subAgentId)).toEqual({ status: 'running', ended: false });
      expect(await taskStatus(sibling.childTaskId)).toBe('running');
      expect(await taskStatus(root)).toBe('running');
    },
    TIMEOUT_MS,
  );

  it(
    'a timed-out sub-agent reports its own tool calls under row-level security, and no other task',
    async () => {
      const root = await newTask('running');
      const of = () =>
        spawn({
          taskStatus: 'running',
          subStatus: 'running',
          parentTaskId: root,
          rootTaskId: root,
        });
      const [busy, idle, foreign] = [await of(), await of(), await of()];
      const outcome = (owner: string, taskId: string, status: string, action: string) =>
        withUserContext(admin, owner, (c) =>
          c.query(
            `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
             VALUES ($1, $2, $3, 'tool.outcome', $4, now(), $5, 'agent-worker', 'system')`,
            [
              ...[ulid(), agentId, taskId, JSON.stringify({ toolRef: 'files', action, status })],
              owner,
            ],
          ),
        );
      await outcome(userId, busy.childTaskId, 'ok', 'read');
      await outcome(userId, busy.childTaskId, 'error', 'write');
      await outcome(userId, busy.childTaskId, 'ok', 'edit');
      await outcome(userId, idle.childTaskId, 'ok', 'delete');
      // A row of another tenant under the same task id is invisible to this user.
      const otherUser = ulid();
      await withUserContext(admin, otherUser, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          otherUser,
          `subagent-${otherUser}`,
        ]),
      );
      await outcome(otherUser, foreign.childTaskId, 'ok', 'delete');

      const collect = collectSubAgentResult(deps);
      const res = await collect(collectInput(root, busy, 'timed_out'));
      expect(res.isError).toBe(true);
      expect(res.content).toBe(
        'sub-agent researcher did not finish in time; it was cancelled. Before it was cancelled it ' +
          'finished 3 tool calls (2 ok); the last was files edit (ok). Its own words and results are not returned.',
      );
      // Only its own task's rows count: the one-call sibling, and a task with no rows at all.
      expect((await collect(collectInput(root, idle, 'timed_out'))).content).toContain(
        'finished 1 tool calls (1 ok); the last was files delete (ok).',
      );
      expect((await collect(collectInput(root, foreign, 'timed_out'))).content).toBe(
        'sub-agent researcher did not finish in time; it was cancelled',
      );
    },
    TIMEOUT_MS,
  );

  it(
    'leaves the agent without an unfinished task once a failed spawn step ended its tree',
    async () => {
      const lonelyAgent = ulid();
      await tx(admin, (c) =>
        c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
          lonelyAgent,
          userId,
        ]),
      );
      const root = ulid();
      const child = ulid();
      await tx(runtime, async (c) => {
        const row = `INSERT INTO runtime.task
          (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
           source_event_id, requested_by, hop, parent_task_id)
          VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, $6, 'user', 0, $7)`;
        // The parent already failed (its second prepare threw); the first child was never started.
        await c.query(row, [root, lonelyAgent, 'failed', `task-${root}`, userId, ulid(), null]);
        await c.query(row, [child, lonelyAgent, 'queued', `task-${child}`, userId, ulid(), root]);
        await c.query(
          `INSERT INTO runtime.sub_agent
             (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name,
              brief, tools_ceiling, status)
           VALUES ($1, $2, $3, $4, $4, $5, 1, 'researcher', 'do the work', '[]', 'running')`,
          [ulid(), userId, lonelyAgent, root, child],
        );
      });
      // The fact that keeps the agent's VM awake; it reads the tenant's tasks (app.user_id).
      const unfinished = (): Promise<boolean> =>
        tx(admin, async (c) => {
          const res = await c.query<{ busy: boolean }>(
            'SELECT computer.agent_has_unfinished_task($1) AS busy',
            [lonelyAgent],
          );
          return res.rows[0]?.busy === true;
        });
      expect(await unfinished()).toBe(true);
      await endSubAgents(deps)({ userId, taskId: root });
      expect(await unfinished()).toBe(false);
    },
    TIMEOUT_MS,
  );
  it(
    'stores the end of a ready workspace and fails pending ones when their sub-agent ends',
    async () => {
      const root = await newTask('running');
      const of = () =>
        spawn({
          taskStatus: 'running',
          subStatus: 'running',
          parentTaskId: root,
          rootTaskId: root,
        });
      const ready = await of();
      const alone = await of();
      const inTree = await of();
      await isolate(ready.subAgentId, 'ready');
      await isolate(alone.subAgentId, 'pending');
      await isolate(inTree.subAgentId, 'pending');
      const finish = vi.fn<WorkspaceClient['finish']>(() =>
        Promise.resolve({ kept: true, headSha: HEAD_SHA }),
      );
      const workspaces = { prepare: vi.fn<WorkspaceClient['prepare']>(), finish };
      const withWorkspaces = { pool: runtime, workspaces };

      const out = await collectSubAgentResult(withWorkspaces)(
        collectInput(root, ready, 'timed_out'),
      );
      expect(finish).toHaveBeenCalledWith({
        ...{ userId, agentId, subAgentId: ready.subAgentId, repoPath: '~/repo', baseSha: BASE_SHA },
      });
      expect(out.content).toContain(`kept on branch sub-agent/${ready.subAgentId}.`);
      expect(await workspace(ready.subAgentId)).toEqual({
        ...{ state: 'kept', head: HEAD_SHA, changed: true },
      });

      await collectSubAgentResult(withWorkspaces)(collectInput(root, alone, 'failed'));
      expect(await workspace(alone.subAgentId)).toEqual({
        state: 'failed',
        head: null,
        changed: null,
      });

      await endSubAgents(withWorkspaces)({ userId, taskId: root });
      expect(await workspace(inTree.subAgentId)).toEqual({
        ...{ state: 'failed', head: null, changed: null },
      });
      expect(await subAgent(inTree.subAgentId)).toEqual({ status: 'cancelled', ended: true });
      expect(await taskStatus(inTree.childTaskId)).toBe('cancelled');
      // Only the ready folder was ever asked about, once.
      expect(finish).toHaveBeenCalledTimes(1);
    },
    TIMEOUT_MS,
  );
});
