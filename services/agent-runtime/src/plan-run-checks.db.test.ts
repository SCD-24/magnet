import { createHash } from 'node:crypto';
import { withUserContext } from '@magnet/db';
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
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

/*
 * Rows are seeded in committed transactions that take the migration lock first (seeds as the
 * store's owner, copied from packages/db/src/__fixtures__/repo-checks.ts) and deleted again in
 * afterAll. The activity runs as runtime_service while this file holds the lock on a session.
 */
describe.skipIf(!DATABASE_URL)('plan checks run against postgres', () => {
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

  const proposal = (id: string) => ({
    ...{ id, tier: 'fast', command: `pnpm ${id}`, timeout_s: 600, paths: [] },
  });
  /** The approval hash of a fast check seeded as ($4 command, $6 script sha256). */
  const hashSql = `runtime.repo_check_hash('fast', $4, $6, '', '', 600)`;

  interface Seed {
    repo: string;
    ids: string[];
    approved?: string;
    rejected?: string;
  }

  /** A plan of `repo` and a requested resolve run of the proposals `ids`. */
  const seedRun = (s: Seed) =>
    owner(async (c) => {
      const [plan, run, requester] = [ulid(), ulid(), ulid()];
      const key = `git.example.org/team/${s.repo}`;
      plans.push({ id: plan, key });
      await c.query(
        `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status, branch)
         VALUES ($1, $2, $3, $4, $5, 'do it', 'done', 'open', 'feat/x')`,
        [plan, user, agent, key, s.repo],
      );
      if (s.approved !== undefined) {
        await c.query(
          `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_text, script_sha256, approval_hash, timeout_s)
           VALUES ($1, $2, $3, 'fast', $4, $5, $6, ${hashSql}, 600)`,
          [
            user,
            key,
            s.approved,
            `pnpm ${s.approved}`,
            `script ${s.approved}`,
            sha(`script ${s.approved}`),
          ],
        );
      }
      if (s.rejected !== undefined) await seedRejected(c, key, s.rejected);
      await c.query(
        `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, repo_path, state, args,
           requested_task_id, task_ids, tainted)
         VALUES ($1, $2, $3, $4, 'resolve', $5, 'requested', $6, $7, '[]', true)`,
        [run, user, agent, plan, REPO_PATH, JSON.stringify(s.ids.map(proposal)), requester],
      );
      return { plan, run, requester, key };
    });

  const seedRejected = (c: pg.PoolClient, key: string, id: string) =>
    c.query(
      `INSERT INTO runtime.repo_check_proposal (user_id, repo_key, approval_hash, check_id, tier, command,
         script_text, script_sha256, timeout_s, state, agent_id)
       VALUES ($1, $2, ${hashSql}, $3, 'fast', $4, $5, $6, 600, 'rejected', $7)`,
      [user, key, id, `pnpm ${id}`, `script ${id}`, sha(`script ${id}`), agent],
    );

  const vmResult = (id: string, text: string): PlanRunResult => ({
    ...{ id, exitCode: 0, durationMs: 0, outputTail: '', timedOut: false, ran: false },
    ...{ scriptText: text, scriptSha256: sha(text), scriptChanged: false },
    ...{ report: new Uint8Array(), reportTruncated: false },
  });

  const fakeClient = (repo: string, ids: string[]) => {
    const facts: RepoFacts = {
      ...{ headSha: HEAD, baseIsAncestor: false, remoteBaseSha: '', baseOnRemoteBase: false },
      ...{ changesBaseSha: '', changesJson: '', changesExit: 0, secretsJson: '', secretsExit: 0 },
      ...{ originUrl: `https://git.example.org/team/${repo}.git`, ancestors: [] },
    };
    return {
      repoFacts: vi.fn<PlanRunClient['repoFacts']>().mockResolvedValue(facts),
      start: vi.fn<PlanRunClient['start']>().mockResolvedValue({ state: 'queued' }),
      get: vi.fn<PlanRunClient['get']>().mockResolvedValue({
        ...{ state: 'done', stopped: false, error: '' },
        results: ids.map((id) => vmResult(id, `script ${id}`)),
      }),
      stop: vi.fn<PlanRunClient['stop']>().mockResolvedValue(undefined),
    };
  };

  const execute = (client: PlanRunClient, s: { run: string; requester: string }) =>
    locked(() =>
      createRunPlanRun({ pool: runtime, planRuns: client, maxMinutes: 120 })({
        ...{ userId: user, parentAgentId: agent, runId: s.run, taskId: s.requester },
      }),
    );

  const state = (s: { plan: string; key: string }) =>
    owner(async (c) => {
      const proposals = await c.query(
        `SELECT check_id, state, source, tainted, script_text FROM runtime.repo_check_proposal
         WHERE repo_key = $1 ORDER BY check_id`,
        [s.key],
      );
      const runs = await c.query('SELECT state, error FROM runtime.verify_run WHERE plan_id = $1', [
        s.plan,
      ]);
      return { proposals: proposals.rows, runs: runs.rows };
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
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const p of plans) {
      await owner(async (c) => {
        await c.query('DELETE FROM runtime.plan WHERE id = $1', [p.id]);
        for (const table of ['repo_check', 'repo_check_proposal']) {
          await c.query(`DELETE FROM runtime.${table} WHERE repo_key = $1`, [p.key]);
        }
      });
    }
    await tx(async (c) => {
      await c.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
    });
    await runtime.end();
    await admin.end();
  }, TIMEOUT_MS);

  it(
    'files each proposal pending and tainted with its resolved script, and passes the run',
    async () => {
      const seeded = await seedRun({ repo: 'file', ids: ['unit', 'lint'] });
      const client = fakeClient('file', ['unit', 'lint']);
      const out = await execute(client, seeded);
      expect(out.isError).toBeUndefined();
      expect(out.content).toContain('proposed: unit, lint');
      expect(client.start.mock.calls[0]?.[0].resolveOnly).toBe(true);
      expect(await state(seeded)).toEqual({
        proposals: [
          { check_id: 'lint', state: 'pending', source: 'proposed', tainted: true },
          { check_id: 'unit', state: 'pending', source: 'proposed', tainted: true },
        ].map((p) => ({ ...p, script_text: `script ${p.check_id}` })),
        runs: [{ state: 'passed', error: null }],
      });
    },
    TIMEOUT_MS,
  );

  it(
    'reports an approved check with an unchanged script and files nothing for it',
    async () => {
      const seeded = await seedRun({ repo: 'approved', ids: ['unit'], approved: 'unit' });
      const out = await execute(fakeClient('approved', ['unit']), seeded);
      expect(out.content).toContain('already approved: unit');
      expect(out.content).not.toContain('proposed:');
      expect((await state(seeded)).proposals).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'does not file a rejected hash again',
    async () => {
      const seeded = await seedRun({ repo: 'rejected', ids: ['unit'], rejected: 'unit' });
      const out = await execute(fakeClient('rejected', ['unit']), seeded);
      expect(out.content).toContain('rejected before, not proposed again: unit');
      const after = await state(seeded);
      expect(after.proposals).toMatchObject([{ check_id: 'unit', state: 'rejected' }]);
      expect(after.runs).toEqual([{ state: 'passed', error: null }]);
    },
    TIMEOUT_MS,
  );

  it(
    'files nothing and fails the run for a foreign origin',
    async () => {
      const seeded = await seedRun({ repo: 'foreign', ids: ['unit'] });
      const client = fakeClient('elsewhere', ['unit']);
      const out = await execute(client, seeded);
      expect(out.isError).toBe(true);
      expect(client.start).not.toHaveBeenCalled();
      expect(await state(seeded)).toEqual({
        proposals: [],
        runs: [{ state: 'failed', error: 'plan_repo_mismatch' }],
      });
    },
    TIMEOUT_MS,
  );
});
