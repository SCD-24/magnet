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
const HEAD = 'c'.repeat(40);
const BASE = 'a'.repeat(40);
const TEMPLATE = 'pnpm test --since {base}';
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

/*
 * A wave verify of a plan with a check that has an affected command, run through the activity and
 * the store's functions as the system writes them: the stored rows keep the approved text, with
 * `{base}` as written. Rows are seeded in committed transactions that take the migration lock
 * first, as plan-run.db.test.ts does, and deleted again in afterAll.
 */
describe.skipIf(!DATABASE_URL)('an affected wave verify against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [user, agent, plan, run, requester] = [ulid(), ulid(), ulid(), ulid(), ulid()];
  const key = `git.example.org/team/affected-${plan}`;

  const owner = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('SET LOCAL ROLE runtime_owner');
      return fn(c);
    });

  beforeAll(async () => {
    await withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        user,
      ]);
    });
    await owner(async (c) => {
      await c.query(
        `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status, branch, base_sha)
         VALUES ($1, $2, $3, $4, 'affected', 'do it', 'done', 'open', 'feat/x', $5)`,
        [plan, user, agent, key, BASE],
      );
      await c.query(
        `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, done_when, status)
         VALUES ($1, 'n1', $2, 1, 1, 't', 'b', 'w', 'started')`,
        [plan, user],
      );
      await c.query(
        `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_sha256, approval_hash, timeout_s, paths, affected_command)
         VALUES ($1, $2, 'unit', 'fast', 'pnpm test', $3, $4, 600, '["src/"]', $5)`,
        [user, key, sha('vitest run'), 'a'.repeat(64), TEMPLATE],
      );
      await c.query(
        `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, scope, wave, repo_path, rerun_id,
           state, args, requested_task_id, task_ids)
         VALUES ($1, $2, $3, $4, 'verify', 'wave', 1, '~/code/app', $5, 'requested', '{}', $6, '["n1"]')`,
        [run, user, agent, plan, ulid(), requester],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await owner(async (c) => {
      await c.query('DELETE FROM runtime.plan WHERE id = $1', [plan]);
      await c.query('DELETE FROM runtime.repo_check WHERE repo_key = $1', [key]);
    });
    await withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
    });
    await runtime.end();
    await admin.end();
  }, TIMEOUT_MS);

  it(
    'keeps the approved template in repo_check, verify_result and plan_check',
    async () => {
      const unit: PlanRunResult = {
        ...{ id: 'unit', exitCode: 0, durationMs: 900, outputTail: '', timedOut: false, ran: true },
        ...{ scriptText: 'vitest run', scriptSha256: sha('vitest run'), scriptChanged: false },
        ...{ report: new Uint8Array(), reportTruncated: false },
      };
      const changes = JSON.stringify({
        data: { changed: [{ path: 'src/a.ts' }], truncated: false },
      });
      const facts: RepoFacts = {
        ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: '', baseOnRemoteBase: false },
        ...{ changesBaseSha: '', changesJson: changes, changesExit: 0, secretsJson: '' },
        ...{ secretsExit: 0, ancestors: [], originUrl: `https://${key}.git` },
      };
      const client = {
        repoFacts: vi.fn<PlanRunClient['repoFacts']>().mockResolvedValue(facts),
        start: vi.fn<PlanRunClient['start']>().mockResolvedValue({ state: 'queued' }),
        get: vi.fn<PlanRunClient['get']>().mockResolvedValue({
          ...{ state: 'done', results: [unit], stopped: false, error: '' },
        }),
        stop: vi.fn<PlanRunClient['stop']>().mockResolvedValue(undefined),
      };
      const lock = await admin.connect();
      await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      let out;
      try {
        const exec = createRunPlanRun({ pool: runtime, planRuns: client, maxMinutes: 120 });
        out = await exec({ userId: user, parentAgentId: agent, runId: run, taskId: requester });
      } finally {
        await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
        lock.release();
      }
      expect(out.content).toContain('verify wave 1 on cccccccccccc: passed');
      const sent = client.start.mock.calls[0]![0].checks;
      expect(sent.map((c) => c.command)).toEqual([`pnpm test --since ${BASE}`]);
      const rows = await owner(async (c) => {
        const q = async (sql: string, id: string) => (await c.query(sql, [id])).rows;
        return {
          card: await q(
            'SELECT affected_command AS c FROM runtime.repo_check WHERE repo_key = $1',
            key,
          ),
          check: await q('SELECT command AS c FROM runtime.plan_check WHERE plan_id = $1', plan),
          result: await q('SELECT command AS c FROM runtime.verify_result WHERE run_id = $1', run),
        };
      });
      const template = [{ c: TEMPLATE }];
      expect(rows).toEqual({ card: template, check: template, result: template });
    },
    TIMEOUT_MS,
  );
});
