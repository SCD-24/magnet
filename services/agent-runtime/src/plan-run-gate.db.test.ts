import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PlanRunClient, RepoFacts } from './plan-run-client.js';
import { createRunPlanRun } from './plan-run.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts; every transaction here takes it first. */
const MIGRATION_LOCK_KEY = 7_421_001;
const REPO_PATH = '~/code/app';
const HEAD = 'c'.repeat(40);
const BASE = 'b'.repeat(40);
const REMOTE = 'd'.repeat(40);

const machine = (data: unknown, exit = 0) => `${JSON.stringify({ head: ['h'], data, exit })}\n`;
const changes = (checkFiles: string[] = []) =>
  machine({ changed: [], truncated: false, checkFiles, skipMarkers: [], depsHash: '' });
const secrets = (n = 0) =>
  machine({ findings: Array.from({ length: n }, () => ({ path: 'a', line: 1, rule: 'k' })) }, n);

/*
 * Rows are seeded in committed transactions that take the migration lock first (seeds as the
 * store's owner, as plan-run.db.test.ts does) and deleted again in afterAll. The activity runs
 * as runtime_service while this file holds the lock on a session. The agent requires the gate.
 */
describe.skipIf(!DATABASE_URL)('gate run against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [user, agent] = [ulid(), ulid()];
  const plans: { id: string; key: string }[] = [];

  const tx = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });
  const owner = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    tx(async (c) => {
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

  /**
   * A plan of `repo` whose every clause the store decides is ok (its task done, the repository
   * set to have no checks, a passed review of HEAD) and a requested gate run of it.
   */
  const seedPlan = (repo: string) =>
    owner(async (c) => {
      const [plan, run, requester] = [ulid(), ulid(), ulid()];
      const key = `git.example.org/team/${repo}`;
      plans.push({ id: plan, key });
      await c.query(
        `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status,
           branch, base_sha, base_ref)
         VALUES ($1, $2, $3, $4, $5, 'do it', 'done', 'open', 'feat/x', $6, 'main')`,
        [plan, user, agent, key, repo, BASE],
      );
      await c.query(
        `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, done_when, status)
         VALUES ($1, 't1', $2, 1, 1, 't', 'b', 'w', 'done')`,
        [plan, user],
      );
      await c.query(
        `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
         VALUES ($1, 'repo', $2, 'no_checks', $3)
         ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value`,
        [user, key, true],
      );
      await c.query(
        `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha, verdict, status,
           recorded_at)
         VALUES ($1, $2, $3, $4, $5, 'pass', 'recorded', now())`,
        [ulid(), plan, user, HEAD, BASE],
      );
      await c.query(
        `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, repo_path, state, args,
           requested_task_id, task_ids)
         VALUES ($1, $2, $3, $4, 'gate', $5, 'requested', '{"has_pr_tool":false}', $6, '[]')`,
        [run, user, agent, plan, REPO_PATH, requester],
      );
      return { plan, run, requester, key };
    });

  const fakeClient = (repo: string, docs: { changesJson?: string; secretsJson?: string } = {}) => {
    const facts: RepoFacts = {
      ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: REMOTE, baseOnRemoteBase: true },
      ...{ changesBaseSha: BASE, changesJson: changes(), changesExit: 0 },
      ...{ secretsJson: secrets(), secretsExit: 0, ...docs },
      ...{ originUrl: `https://git.example.org/team/${repo}.git`, ancestors: [] },
    };
    if (docs.secretsJson !== undefined) facts.secretsExit = 1;
    return {
      repoFacts: vi.fn<PlanRunClient['repoFacts']>().mockResolvedValue(facts),
      start: vi.fn<PlanRunClient['start']>(),
      get: vi.fn<PlanRunClient['get']>(),
      stop: vi.fn<PlanRunClient['stop']>().mockResolvedValue(undefined),
    };
  };

  const execute = (client: PlanRunClient, s: { run: string; requester: string }) =>
    locked(() =>
      createRunPlanRun({ pool: runtime, planRuns: client, maxMinutes: 120 })({
        ...{ userId: user, parentAgentId: agent, runId: s.run, taskId: s.requester },
      }),
    );

  const state = (plan: string) =>
    owner(async (c) => {
      const q = async (sql: string) => (await c.query(sql, [plan])).rows;
      const [p] = await q('SELECT status, ship_mode FROM runtime.plan WHERE id = $1');
      const runs = await q(
        'SELECT state, error, commit_sha FROM runtime.verify_run WHERE plan_id = $1',
      );
      const gates = await q(
        'SELECT state, commit_sha, remote_base_sha, check_files FROM runtime.plan_gate WHERE plan_id = $1',
      );
      return { plan: p, runs, gates };
    });

  beforeAll(async () => {
    await tx(async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `m-${user}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        user,
      ]);
    });
    await owner(async (c) => {
      await c.query(
        `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
         VALUES ($1, 'agent', $2, 'require_gate', $3)
         ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value`,
        [user, agent, true],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await owner(async (c) => {
      for (const p of plans) {
        await c.query('DELETE FROM runtime.plan WHERE id = $1', [p.id]);
        await c.query(`DELETE FROM runtime.dev_setting WHERE scope = 'repo' AND scope_id = $1`, [
          p.key,
        ]);
      }
      await c.query(`DELETE FROM runtime.dev_setting WHERE scope = 'agent' AND scope_id = $1`, [
        agent,
      ]);
    });
    await tx(async (c) => {
      await c.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
    });
    await runtime.end();
    await admin.end();
  }, TIMEOUT_MS);

  it(
    'makes the plan ready_to_ship when every clause is ok; a second execution computes nothing',
    async () => {
      const seeded = await seedPlan('pass');
      const client = fakeClient('pass');
      const first = await execute(client, seeded);
      expect(first.isError).toBeUndefined();
      expect(first.content).toContain('ship gate on cccccccccccc: passed');
      expect(first.content).toContain('base: ok - the plan base is an ancestor of this commit');
      expect(first.content).toContain('call plan ship with result {pushed_sha}');
      const after = await state(seeded.plan);
      expect(after).toEqual({
        plan: { status: 'ready_to_ship', ship_mode: 'push-only' },
        runs: [{ state: 'passed', error: null, commit_sha: HEAD }],
        gates: [{ state: 'passed', commit_sha: HEAD, remote_base_sha: REMOTE, check_files: [] }],
      });
      const again = fakeClient('pass');
      expect(await execute(again, seeded)).toEqual(first);
      expect(again.repoFacts).not.toHaveBeenCalled();
      expect(await state(seeded.plan)).toEqual(after);
    },
    TIMEOUT_MS,
  );

  it(
    'asks for the acknowledgement of a check file and leaves the plan open',
    async () => {
      const seeded = await seedPlan('ack');
      const out = await execute(
        fakeClient('ack', { changesJson: changes(['ci/test.sh']) }),
        seeded,
      );
      expect(out.content).toContain("ship gate on cccccccccccc: needs the user's acknowledgement");
      expect(out.content).toContain('define the checks: ci/test.sh');
      expect(await state(seeded.plan)).toMatchObject({
        plan: { status: 'open', ship_mode: null },
        runs: [{ state: 'failed', error: null }],
        gates: [{ state: 'needs_ack', check_files: ['ci/test.sh'] }],
      });
    },
    TIMEOUT_MS,
  );

  it(
    'fails the gate on a secrets finding',
    async () => {
      const seeded = await seedPlan('secret');
      const out = await execute(fakeClient('secret', { secretsJson: secrets(2) }), seeded);
      expect(out.content).toContain('ship gate on cccccccccccc: not passed');
      expect(out.content).toContain('secrets: NOT ok - 2 possible secrets found in the change');
      expect(await state(seeded.plan)).toMatchObject({
        plan: { status: 'open' },
        runs: [{ state: 'failed', error: null }],
        gates: [{ state: 'failed' }],
      });
    },
    TIMEOUT_MS,
  );

  it(
    'computes nothing for a foreign origin',
    async () => {
      const seeded = await seedPlan('foreign');
      const out = await execute(fakeClient('elsewhere'), seeded);
      expect(out.isError).toBe(true);
      expect(await state(seeded.plan)).toEqual({
        plan: { status: 'open', ship_mode: null },
        runs: [{ state: 'failed', error: 'plan_repo_mismatch', commit_sha: null }],
        gates: [],
      });
    },
    TIMEOUT_MS,
  );
});
