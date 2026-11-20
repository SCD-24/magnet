import { withUserContext } from '@magnet/db';
import type { MergeSubAgentWorkspacesInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { mergeSubAgentWorkspaces } from './sub-agent-merge.js';
import type { WorkspaceClient, WorkspaceMergeAnswer } from './sub-agent-workspace.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts; every transaction here takes it first. */
const MIGRATION_LOCK_KEY = 7_421_001;
const REPO = '~/code/app';
const HEAD = 'c'.repeat(40);
const TARGET = 'd'.repeat(40);

/*
 * Every row is seeded under fresh ids and left in the `_test` database; nothing is deleted, as in
 * sub-agent-workspace-prepare.db.test.ts. Seeds take the migration lock in their own transaction,
 * and the activity runs while this file holds it on a session of its own.
 */
describe.skipIf(!DATABASE_URL)('mergeSubAgentWorkspaces against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userA, userB, agentA, agentA2, agentB] = [ulid(), ulid(), ulid(), ulid(), ulid()];
  const [plan, planB, leadTask, earlierTask] = [ulid(), ulid(), ulid(), ulid()];
  const id = {
    n1: ulid(),
    n2: ulid(),
    failed: ulid(),
    timedOut: ulid(),
    reviewer: ulid(),
    old: ulid(),
    newer: ulid(),
    helper: ulid(),
    earlier: ulid(),
    tenantB: ulid(),
  };

  /** Run `fn` as `user` in a committed transaction that takes the migration lock first. */
  const tx = <T>(pool: pg.Pool, user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });

  /** Run the activity while this file holds the migration lock on its own admin session. */
  const locked = async <T>(fn: () => Promise<T>): Promise<T> => {
    const lock = await admin.connect();
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      return await fn();
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      lock.release();
    }
  };

  const seedUser = (c: pg.PoolClient, user: string, agents: string[]) =>
    c
      .query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, `m-${user}`])
      .then(async () => {
        for (const a of agents) {
          await c.query(
            `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
            [a, user],
          );
        }
      });

  const addPlan = (c: pg.PoolClient, p: { id: string; user: string; agent: string }) =>
    c.query(
      `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status, branch)
       VALUES ($1, $2, $3, $4, 'repo', 'do it', 'done', 'open', 'feat/merge')`,
      [p.id, p.user, p.agent, `repo-${p.id}`],
    );

  const addTask = (c: pg.PoolClient, p: string, user: string, task: string, at: number[]) =>
    c.query(
      `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, done_when)
       VALUES ($1, $2, $3, $4, $5, 't', 'b', 'w')`,
      [p, task, user, ...at],
    );

  /** A kept worktree sub-agent row; `ago` seconds old. */
  const addSub = (
    c: pg.PoolClient,
    s: { id: string; user: string; agent: string; plan: string; task: string | null },
    o: { parent?: string; status?: string; review?: string; parentSub?: string; ago: number },
  ) =>
    c.query(
      `INSERT INTO runtime.sub_agent
         (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id,
          depth, name, brief, tools_ceiling, isolation, plan_id, plan_task_id, review_id,
          workspace_repo, workspace_kind, workspace_branch, workspace_path, workspace_head_sha,
          workspace_state, status, created_at)
       VALUES ($1, $2, $3, $4, $4, $5, $6, 1, 'b', 'b', '[]', 'workspace', $7, $8, $9, $10,
         'worktree', $11, $12, $13, 'kept', $14, now() - make_interval(secs => $15))`,
      [
        ...[s.id, s.user, s.agent, o.parent ?? leadTask, ulid(), o.parentSub ?? null, s.plan],
        ...[s.task, o.review ?? null, REPO, `sub/${s.id.toLowerCase()}`],
        ...[`/home/agent/.sub-agents/${s.id.toLowerCase()}`, HEAD, o.status ?? 'completed', o.ago],
      ],
    );

  beforeAll(async () => {
    await tx(admin, userA, async (c) => {
      await seedUser(c, userA, [agentA, agentA2]);
      await addPlan(c, { id: plan, user: userA, agent: agentA });
      const tasks: [string, number[]][] = [
        ...[
          ['n1', [1, 2]],
          ['n2', [1, 1]],
          ['n3', [2, 1]],
        ],
        ...[
          ['n4', [2, 2]],
          ['n5', [1, 3]],
        ],
      ] as [string, number[]][];
      for (const [task, at] of tasks) await addTask(c, plan, userA, task, at);
    });
    await tx(admin, userB, async (c) => {
      await seedUser(c, userB, [agentB]);
      await addPlan(c, { id: planB, user: userB, agent: agentB });
      await addTask(c, planB, userB, 'n1', [1, 1]);
    });
    const a = (sub: string, task: string | null) => ({
      ...{ id: sub, user: userA, agent: agentA, plan, task },
    });
    await tx(runtime, userA, async (c) => {
      await addSub(c, a(id.n1, 'n1'), { ago: 50 });
      await addSub(c, a(id.n2, 'n2'), { ago: 50 });
      await addSub(c, a(id.helper, 'n2'), { parentSub: id.n2, parent: ulid(), ago: 10 });
      await addSub(c, a(id.failed, 'n3'), { status: 'failed', ago: 50 });
      await addSub(c, a(id.timedOut, 'n3'), { status: 'timed_out', ago: 40 });
      await addSub(c, a(id.reviewer, 'n4'), { review: ulid(), ago: 5 });
      await addSub(c, a(id.old, 'n4'), { ago: 100 });
      await addSub(c, a(id.newer, 'n4'), { ago: 50 });
      await addSub(c, a(id.earlier, 'n5'), { parent: earlierTask, ago: 500 });
    });
    await tx(runtime, userB, (c) =>
      addSub(
        c,
        { id: id.tenantB, user: userB, agent: agentB, plan: planB, task: 'n1' },
        { ago: 50 },
      ),
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const round: MergeSubAgentWorkspacesInput = {
    ...{ userId: '', taskId: leadTask, parentAgentId: agentA },
    subAgentIds: [],
    requestId: ulid(),
  };

  const OUTCOMES: Record<string, WorkspaceMergeAnswer['results'][number]['outcome']> = {
    [id.n2]: 'merged',
    [id.n1]: 'conflict',
    [id.earlier]: 'merged',
    [id.newer]: 'uncommitted',
  };

  const client = () => {
    const merge = vi.fn<NonNullable<WorkspaceClient['merge']>>(async (req) => ({
      ...{ target: 'updated' as const, headSha: TARGET },
      results: req.branches.map((b) => ({
        ...{ subAgentId: b.subAgentId, outcome: OUTCOMES[b.subAgentId] ?? 'failed' },
        ...{ conflictFiles: ['src/a.ts'], truncated: false },
      })),
    }));
    return { merge, workspaces: { prepare: vi.fn(), finish: vi.fn(), merge } };
  };

  const states = async () => {
    const res = await tx(runtime, userA, (c) =>
      c.query<{ id: string; workspace_state: string; workspace_head_sha: string }>(
        'SELECT id, workspace_state, workspace_head_sha FROM runtime.sub_agent WHERE plan_id = $1',
        [plan],
      ),
    );
    return Object.fromEntries(
      res.rows.map((r) => [r.id, [r.workspace_state, r.workspace_head_sha]]),
    );
  };

  const roundIds = () => [id.n1, id.n2, id.newer];

  it(
    "finds nothing for another tenant or another agent of the caller's tenant",
    async () => {
      const { merge, workspaces } = client();
      const run = mergeSubAgentWorkspaces({ pool: runtime, workspaces });
      const asB = { ...round, userId: userB, parentAgentId: agentB, subAgentIds: roundIds() };
      expect(await locked(() => run(asB))).toEqual({ notes: [], extra: '' });
      const asA2 = { ...round, userId: userA, parentAgentId: agentA2, subAgentIds: roundIds() };
      expect(await locked(() => run(asA2))).toEqual({ notes: [], extra: '' });
      expect(merge).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );

  it(
    'merges the kept task rows of the round plan in task order and stores each outcome',
    async () => {
      const { merge, workspaces } = client();
      const run = mergeSubAgentWorkspaces({ pool: runtime, workspaces });
      const res = await locked(() => run({ ...round, userId: userA, subAgentIds: roundIds() }));
      expect(merge).toHaveBeenCalledTimes(1);
      expect(merge.mock.calls[0]?.[0]).toMatchObject({
        ...{ userId: userA, agentId: agentA, repoPath: REPO, targetBranch: 'feat/merge' },
        branches: [id.n2, id.n1, id.earlier, id.newer].map((s) => ({
          subAgentId: s,
          headSha: HEAD,
        })),
      });
      expect(res.notes.map((n) => n.subAgentId).sort()).toEqual(roundIds().sort());
      expect(res.extra).toBe(
        `Also merged now, from earlier rounds: sub/${id.earlier.toLowerCase()}.`,
      );
      expect(await states()).toEqual({
        ...{ [id.n2]: ['merged', TARGET], [id.n1]: ['conflict', HEAD] },
        ...{ [id.earlier]: ['merged', TARGET], [id.newer]: ['uncommitted', HEAD] },
        ...{ [id.old]: ['kept', HEAD], [id.helper]: ['kept', HEAD], [id.reviewer]: ['kept', HEAD] },
        ...{ [id.failed]: ['kept', HEAD], [id.timedOut]: ['kept', HEAD] },
      });
    },
    TIMEOUT_MS,
  );

  it(
    'finds nothing on a second run',
    async () => {
      const { merge, workspaces } = client();
      const run = mergeSubAgentWorkspaces({ pool: runtime, workspaces });
      const res = await locked(() => run({ ...round, userId: userA, subAgentIds: roundIds() }));
      expect(res).toEqual({ notes: [], extra: '' });
      expect(merge).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );
});
