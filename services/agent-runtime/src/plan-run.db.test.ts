import { createHash } from 'node:crypto';
import { withUserContext } from '@magnet/db';
import { PLAN_RUN_FAILED_TEXT } from '@magnet/runtime-contracts';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PlanRunClient, PlanRunResult, RepoFacts } from './plan-run-client.js';
import { createRunPlanRun } from './plan-run.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts; every transaction here takes it first. */
const MIGRATION_LOCK_KEY = 7_421_001;
const REPO_PATH = '~/code/app';
const HEAD = 'c'.repeat(40);
const SUB_HEAD = 'b'.repeat(40);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

/*
 * Rows are seeded in committed transactions that take the migration lock first (seeds as the
 * store's owner, copied from packages/db/src/__fixtures__/repo-checks.ts) and deleted again in
 * afterAll. The activity runs as runtime_service while this file holds the lock on a session.
 */
describe.skipIf(!DATABASE_URL)('runPlanRun against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userA, userB, agentA, agentA2, agentB] = [ulid(), ulid(), ulid(), ulid(), ulid()];
  const plans: { user: string; id: string }[] = [];

  const tx = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });
  const owner = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    tx(user, async (c) => {
      await c.query('SET LOCAL ROLE runtime_owner');
      return fn(c);
    });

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

  const seedUser = (user: string, agents: string[]) =>
    tx(user, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `m-${user}`,
      ]);
      for (const a of agents) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [a, user],
        );
      }
    });

  interface Seed {
    user: string;
    agent: string;
    repo: string;
    tasks: string[];
    check?: boolean;
    noChecks?: boolean;
    subHead?: string;
    /** A newer sub-agent row of the last task: no head, its worktree still to be merged. */
    newerNoHead?: boolean;
  }

  /** A plan of `repo` with started wave-1 tasks and a requested verify run of them. */
  const seedPlan = (s: Seed) =>
    owner(s.user, async (c) => {
      const [plan, run, requester] = [ulid(), ulid(), ulid()];
      plans.push({ user: s.user, id: plan });
      const key = `git.example.org/team/${s.repo}`;
      await c.query(
        `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status, branch)
         VALUES ($1, $2, $3, $4, $5, 'do it', 'done', 'open', 'feat/x')`,
        [plan, s.user, s.agent, key, s.repo],
      );
      for (const [i, t] of s.tasks.entries()) {
        await c.query(
          `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, done_when, status)
           VALUES ($1, $2, $3, 1, $4, 't', 'b', 'w', 'started')`,
          [plan, t, s.user, i + 1],
        );
      }
      if (s.check === true) {
        await c.query(
          `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_sha256, approval_hash, timeout_s)
           VALUES ($1, $2, 'unit', 'fast', 'pnpm test', $3, $4, 600)`,
          [s.user, key, sha('vitest run'), 'a'.repeat(64)],
        );
      }
      if (s.noChecks === true) {
        await c.query(
          'INSERT INTO runtime.repo_setting (user_id, repo_key, no_checks) VALUES ($1, $2, true)',
          [s.user, key],
        );
      }
      if (s.subHead !== undefined) await seedSub(c, s, plan, s.subHead);
      if (s.newerNoHead === true) await seedSub(c, s, plan, null, 'ready');
      await c.query(
        `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, scope, wave, repo_path, rerun_id,
           state, args, requested_task_id, task_ids)
         VALUES ($1, $2, $3, $4, 'verify', 'wave', 1, $5, $6, 'requested', $7, $8, $9)`,
        [
          run,
          s.user,
          s.agent,
          plan,
          REPO_PATH,
          ulid(),
          JSON.stringify(s.noChecks ? { no_checks: true } : {}),
          requester,
          JSON.stringify(s.tasks),
        ],
      );
      return { plan, run, requester, key };
    });

  /** A merged workspace sub-agent of the last task of `s`, whose head is `head`. */
  const seedSub = (
    c: pg.PoolClient,
    s: Seed,
    plan: string,
    head: string | null,
    workspaceState = 'merged',
  ) =>
    c.query(
      `INSERT INTO runtime.sub_agent
         (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name, brief,
          tools_ceiling, isolation, plan_id, plan_task_id, workspace_repo, workspace_kind,
          workspace_branch, workspace_path, workspace_head_sha, workspace_state, status, created_at)
       VALUES ($1, $2, $3, $4, $4, $5, 1, 'b', 'b', '[]', 'workspace', $6, $7, $8, 'worktree',
         'sub/x', '/home/agent/.sub-agents/x', $9, $10, 'completed',
         CASE WHEN $10 = 'merged' THEN now() - interval '1 hour' ELSE now() END)`,
      [
        ...[ulid(), s.user, s.agent, ulid(), ulid(), plan, s.tasks[s.tasks.length - 1]!],
        ...[REPO_PATH, head, workspaceState],
      ],
    );

  const vmResult = (exitCode: number): PlanRunResult => ({
    ...{ id: 'unit', exitCode, durationMs: 1200, outputTail: 'tail', timedOut: false, ran: true },
    ...{ scriptText: 'vitest run', scriptSha256: sha('vitest run'), scriptChanged: false },
    ...{ report: new Uint8Array(), reportTruncated: false },
  });

  const fakeClient = (repo: string, exitCode = 0, ancestors: boolean[] = []) => {
    const facts: RepoFacts = {
      ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: '', baseOnRemoteBase: false },
      ...{ changesBaseSha: '', changesJson: '', changesExit: 0, secretsJson: '', secretsExit: 0 },
      ...{ originUrl: `https://git.example.org/team/${repo}.git`, ancestors },
    };
    return {
      repoFacts: vi.fn<PlanRunClient['repoFacts']>().mockResolvedValue(facts),
      start: vi.fn<PlanRunClient['start']>().mockResolvedValue({ state: 'queued' }),
      get: vi.fn<PlanRunClient['get']>().mockResolvedValue({
        ...{ state: 'done', results: [vmResult(exitCode)], stopped: false, error: '' },
      }),
      stop: vi.fn<PlanRunClient['stop']>().mockResolvedValue(undefined),
    };
  };

  const execute = (
    client: PlanRunClient,
    input: { user: string; agent: string; run: string; requester: string },
  ) =>
    locked(() =>
      createRunPlanRun({ pool: runtime, planRuns: client, maxMinutes: 120 })({
        ...{
          userId: input.user,
          parentAgentId: input.agent,
          runId: input.run,
          taskId: input.requester,
        },
      }),
    );

  const state = (user: string, plan: string) =>
    owner(user, async (c) => {
      const q = async (sql: string) => (await c.query(sql, [plan])).rows;
      const tasks = await q(
        'SELECT id, status FROM runtime.plan_task WHERE plan_id = $1 ORDER BY id',
      );
      const checks = await q(`SELECT command, source FROM runtime.plan_check WHERE plan_id = $1`);
      const attempts = await q(
        `SELECT task_id FROM runtime.plan_attempt WHERE plan_id = $1 AND cause = 'verify_failed'`,
      );
      const runs = await q('SELECT state, error FROM runtime.verify_run WHERE plan_id = $1');
      const results = await q(
        'SELECT r.check_id, r.attempt FROM runtime.verify_result r JOIN runtime.verify_run v ON v.id = r.run_id WHERE v.plan_id = $1',
      );
      return {
        tasks: Object.fromEntries(tasks.map((t) => [t.id, t.status])),
        checks,
        attempts,
        runs,
        results,
      };
    });

  beforeAll(async () => {
    await seedUser(userA, [agentA, agentA2]);
    await seedUser(userB, [agentB]);
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const p of plans) {
      await owner(p.user, async (c) => {
        await c.query('DELETE FROM runtime.sub_agent WHERE plan_id = $1', [p.id]);
        const keys = await c.query<{ repo_key: string }>(
          'DELETE FROM runtime.plan WHERE id = $1 RETURNING repo_key',
          [p.id],
        );
        for (const table of ['repo_check', 'repo_check_proposal', 'repo_setting']) {
          await c.query(`DELETE FROM runtime.${table} WHERE repo_key = $1`, [
            keys.rows[0]?.repo_key,
          ]);
        }
      });
    }
    for (const [user, agents] of [
      [userA, [agentA, agentA2]],
      [userB, [agentB]],
    ] as const) {
      await tx(user, async (c) => {
        await c.query('DELETE FROM registry.agent WHERE id = ANY ($1::text[])', [agents]);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
      });
    }
    await runtime.end();
    await admin.end();
  }, TIMEOUT_MS);

  it(
    'marks the started tasks done on a pass and writes runtime plan_check rows; a second execution writes nothing',
    async () => {
      const seeded = await seedPlan({
        user: userA,
        agent: agentA,
        repo: 'pass',
        tasks: ['n1', 'n2'],
        check: true,
      });
      const client = fakeClient('pass');
      const first = await execute(client, { user: userA, agent: agentA, ...seeded });
      expect(first.isError).toBeUndefined();
      expect(first.content).toContain('verify wave 1 on cccccccccccc: passed');
      expect(first.content).toContain('marked done: n1, n2');
      const after = await state(userA, seeded.plan);
      expect(after.tasks).toEqual({ n1: 'done', n2: 'done' });
      expect(after.checks).toEqual([{ command: 'pnpm test', source: 'runtime' }]);
      expect(after.runs).toEqual([{ state: 'passed', error: null }]);
      const again = fakeClient('pass');
      const second = await execute(again, { user: userA, agent: agentA, ...seeded });
      expect(second).toEqual(first);
      expect(await state(userA, seeded.plan)).toEqual(after);
      expect(again.repoFacts).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );

  it(
    'adds one attempt per task when the check fails on both runs',
    async () => {
      const seeded = await seedPlan({
        user: userA,
        agent: agentA,
        repo: 'fail',
        tasks: ['n1'],
        check: true,
      });
      const client = fakeClient('fail', 1);
      const out = await execute(client, { user: userA, agent: agentA, ...seeded });
      expect(out.content).toContain('unit (fast): failed (exit 1)');
      const after = await state(userA, seeded.plan);
      expect(after.tasks).toEqual({ n1: 'started' });
      expect(after.attempts).toEqual([{ task_id: 'n1' }]);
      expect(after.results).toHaveLength(2);
      expect(after.runs).toEqual([{ state: 'failed', error: null }]);
    },
    TIMEOUT_MS,
  );

  it(
    "refuses another user's run id and another agent's run, and writes nothing",
    async () => {
      const seededB = await seedPlan({
        user: userB,
        agent: agentB,
        repo: 'tenant',
        tasks: ['n1'],
        check: true,
      });
      const seededA = await seedPlan({
        user: userA,
        agent: agentA,
        repo: 'agent',
        tasks: ['n1'],
        check: true,
      });
      const client = fakeClient('tenant');
      const foreign = await execute(client, { user: userA, agent: agentA, ...seededB });
      const otherAgent = await execute(client, { user: userA, agent: agentA2, ...seededA });
      for (const out of [foreign, otherAgent]) {
        expect(out).toEqual({ content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true });
      }
      expect(client.repoFacts).not.toHaveBeenCalled();
      expect((await state(userB, seededB.plan)).runs).toEqual([
        { state: 'requested', error: null },
      ]);
      expect((await state(userA, seededA.plan)).runs).toEqual([
        { state: 'requested', error: null },
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    'leaves a task whose sub-agent head is not in the verified commit started',
    async () => {
      const seed = { user: userA, agent: agentA, repo: 'merge', tasks: ['n1', 'n2'], check: true };
      const seeded = await seedPlan({ ...seed, subHead: SUB_HEAD });
      const client = fakeClient('merge', 0, [false]);
      const out = await execute(client, { user: userA, agent: agentA, ...seeded });
      expect(client.repoFacts.mock.calls[0]?.[0].ancestorShas).toEqual([SUB_HEAD]);
      expect((await state(userA, seeded.plan)).tasks).toEqual({ n1: 'done', n2: 'started' });
      expect(out.content).toContain(
        'not marked done - its sub-agent branch is not in the verified commit: n2',
      );
    },
    TIMEOUT_MS,
  );

  it(
    'leaves a task started when its newest sub-agent row has no head, though an older one merged',
    async () => {
      const seed = { user: userA, agent: agentA, repo: 'newer', tasks: ['n1', 'n2'], check: true };
      const seeded = await seedPlan({ ...seed, subHead: SUB_HEAD, newerNoHead: true });
      const client = fakeClient('newer', 0, [true]);
      await execute(client, { user: userA, agent: agentA, ...seeded });
      expect((await state(userA, seeded.plan)).tasks).toEqual({ n1: 'done', n2: 'started' });
    },
    TIMEOUT_MS,
  );

  it(
    'records output holding NUL and a lone surrogate as jsonb text',
    async () => {
      const seed = { user: userA, agent: agentA, repo: 'dirty', tasks: ['n1'], check: true };
      const seeded = await seedPlan(seed);
      const client = fakeClient('dirty', 1);
      const dirty = { ...vmResult(1), outputTail: `\0${'x'.repeat(70_000)}😀\ud800` };
      client.get.mockResolvedValue({ state: 'done', results: [dirty], stopped: false, error: '' });
      await execute(client, { user: userA, agent: agentA, ...seeded });
      const sql = `SELECT r.output_tail FROM runtime.verify_result r
        JOIN runtime.verify_run v ON v.id = r.run_id WHERE v.plan_id = $1`;
      const rows = await owner(userA, async (c) => (await c.query(sql, [seeded.plan])).rows);
      expect(rows[0]?.output_tail.endsWith('😀\ufffd')).toBe(true);
      expect(rows[0]?.output_tail).not.toContain('\0');
    },
    TIMEOUT_MS,
  );

  it(
    'marks the tasks of a zero-check run done only with a matching origin',
    async () => {
      const seed = { user: userA, agent: agentA, tasks: ['n1'], noChecks: true };
      const foreign = await seedPlan({ ...seed, repo: 'zero-a' });
      const refused = await execute(fakeClient('elsewhere'), {
        user: userA,
        agent: agentA,
        ...foreign,
      });
      expect(refused.content).toBe('repo_path is not the repository of this plan');
      expect(await state(userA, foreign.plan)).toMatchObject({
        tasks: { n1: 'started' },
        runs: [{ state: 'failed', error: 'plan_repo_mismatch' }],
      });
      const matching = await seedPlan({ ...seed, repo: 'zero-b' });
      const client = fakeClient('zero-b');
      const out = await execute(client, { user: userA, agent: agentA, ...matching });
      expect(client.start).not.toHaveBeenCalled();
      expect(out.content).toContain('no checks ran: the user set this repository to have none');
      expect((await state(userA, matching.plan)).tasks).toEqual({ n1: 'done' });
    },
    TIMEOUT_MS,
  );
});
