import { withUserContext } from '@magnet/db';
import type { PrepareSubAgentWorkspaceInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import type { WorkspaceClient } from './sub-agent-workspace.js';
import { prepareSubAgentWorkspace } from './sub-agent-workspace-prepare.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts; every transaction here takes it first. */
const MIGRATION_LOCK_KEY = 7_421_001;
const REPO = '~/code/app';
const BASE_SHA = 'c'.repeat(40);

describe.skipIf(!DATABASE_URL)('prepareSubAgentWorkspace against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userA, userB, agentA, agentB, plan] = [ulid(), ulid(), ulid(), ulid(), ulid()];

  /** Run `fn` as `user` in a committed transaction that takes the migration lock first. */
  const tx = <T>(pool: pg.Pool, user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });

  /**
   * Run the activity while this file holds the migration lock on its own admin connection: the
   * activity's own transactions do not take it, and plan-store tests re-apply a migration.
   */
  const locked = async <T>(fn: (lock: pg.PoolClient) => Promise<T>): Promise<T> => {
    const lock = await admin.connect();
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      return await fn(lock);
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      lock.release();
    }
  };

  const seedUser = (user: string, agent: string) =>
    tx(admin, user, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `ws-${user}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        user,
      ]);
    });

  beforeAll(async () => {
    await seedUser(userA, agentA);
    await seedUser(userB, agentB);
    await tx(admin, userA, (c) =>
      c.query(
        `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status, branch)
         VALUES ($1, $2, $3, $4, 'repo', 'do it', 'done', 'open', 'feat/ws')`,
        [plan, userA, agentA, `repo-${plan}`],
      ),
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const insertTask = (c: pg.PoolClient, id: string, parent: string | null) =>
    c.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
          source_event_id, requested_by, hop, correlation_id, parent_task_id)
       VALUES ($1, $2, 'Respond', 'running', $3, $4, 'normal', $5, $6, $7, 0, NULL, $8)`,
      [
        ...[id, agentA, `task-${id}`, userA, parent === null ? 0 : 1, ulid()],
        ...[parent === null ? 'user' : `agent:${agentA}`, parent],
      ],
    );

  /** A pending isolated sub-agent for a plan task, as prepareSubAgent writes it. */
  const spawn = async (): Promise<PrepareSubAgentWorkspaceInput> => {
    const [root, child, subAgentId, requestId] = [ulid(), ulid(), ulid(), ulid()];
    await tx(runtime, userA, async (c) => {
      await insertTask(c, root, null);
      await insertTask(c, child, root);
      await c.query(
        `INSERT INTO runtime.sub_agent
           (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name, brief,
            tools_ceiling, skills, isolation, plan_id, plan_task_id, workspace_repo, workspace_state,
            status)
         VALUES ($1, $2, $3, $4, $4, $5, 1, 'builder', 'build it', '[]', '[]', 'workspace', $6,
           'n1-build', $7, 'pending', 'running')`,
        [subAgentId, userA, agentA, root, child, plan, REPO],
      );
    });
    return {
      ...{ userId: userA, parentAgentId: agentA, subAgentId, requestId },
      childInput: {
        ...{ taskId: child, userId: userA, ownerAgentId: agentA, threadId: requestId },
        ...{ sourceEventId: requestId, mode: 'normal', userText: 'brief' },
      },
    };
  };

  const stored = async (id: string) =>
    (
      await tx(runtime, userA, (c) =>
        c.query(
          `SELECT workspace_state, workspace_path, workspace_kind, workspace_branch,
             workspace_base_sha FROM runtime.sub_agent WHERE id = $1`,
          [id],
        ),
      )
    ).rows[0] as Record<string, unknown> | undefined;

  const pathOf = (id: string) => `/home/agent/.sub-agents/${id.toLowerCase()}`;

  const activity = (prepare: WorkspaceClient['prepare']) =>
    prepareSubAgentWorkspace({ pool: runtime, workspaces: { prepare, finish: vi.fn() } });

  it(
    'makes a pending folder ready, stores it and answers the same on a second call',
    async () => {
      const input = await spawn();
      const prepare = vi.fn<WorkspaceClient['prepare']>((req) =>
        Promise.resolve({
          ...{ path: pathOf(req.subAgentId), kind: 'worktree' as const },
          ...{ branch: `sub/${req.subAgentId}`, baseSha: BASE_SHA },
        }),
      );
      const run = activity(prepare);
      const first = await locked(() => run(input));
      expect(first.status).toBe('ready');
      expect(prepare.mock.calls[0]?.[0]).toMatchObject({
        ...{ repoPath: REPO, baseRef: 'refs/heads/feat/ws', requestId: input.requestId },
      });
      const after = await stored(input.subAgentId);
      expect(after).toEqual({
        ...{ workspace_state: 'ready', workspace_path: pathOf(input.subAgentId) },
        ...{ workspace_kind: 'worktree', workspace_branch: `sub/${input.subAgentId}` },
        workspace_base_sha: BASE_SHA,
      });
      expect(await locked(() => run(input))).toEqual(first);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(await stored(input.subAgentId)).toEqual(after);
    },
    TIMEOUT_MS,
  );

  it(
    "answers another tenant's sub-agent as unknown, without calling the VM",
    async () => {
      const input = await spawn();
      const prepare = vi.fn<WorkspaceClient['prepare']>();
      const res = await locked(() =>
        activity(prepare)({ ...input, userId: userB, parentAgentId: agentB }),
      );
      expect(res).toEqual({ status: 'failed', error: 'workspace: unknown sub-agent' });
      expect(prepare).not.toHaveBeenCalled();
      expect((await stored(input.subAgentId))?.['workspace_state']).toBe('pending');
    },
    TIMEOUT_MS,
  );

  it(
    'answers failed and keeps the row failed when it fails while the VM works',
    async () => {
      const input = await spawn();
      const res = await locked((lock) => {
        const prepare = vi.fn<WorkspaceClient['prepare']>(async (req) => {
          // The sub-agent ends while the VM call is open (the lock is re-entrant on this session).
          await lock.query('BEGIN');
          await lock.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
          await lock.query("SELECT set_config('app.user_id', $1, true)", [userA]);
          const ended = await lock.query(
            "UPDATE runtime.sub_agent SET workspace_state = 'failed' WHERE id = $1",
            [req.subAgentId],
          );
          await lock.query('COMMIT');
          expect(ended.rowCount).toBe(1);
          return { path: pathOf(req.subAgentId), kind: 'folder', branch: '', baseSha: '' };
        });
        return activity(prepare)(input);
      });
      expect(res).toEqual({
        status: 'failed',
        error: 'workspace: the sub-agent ended before its folder was ready',
      });
      expect(await stored(input.subAgentId)).toMatchObject({
        workspace_state: 'failed',
        workspace_path: null,
      });
    },
    TIMEOUT_MS,
  );
});
