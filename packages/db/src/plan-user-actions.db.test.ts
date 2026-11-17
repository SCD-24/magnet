import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  dbUrl,
  expectDenied,
  fixture,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  PLAN_REFUSAL_STATE,
  PLAN_ROLE,
  planTx,
  readPlan,
  seedTask,
  setTaskStatus,
  taskItem,
} from './__fixtures__/plan.js';
import { BASE_SHA, COMMIT_SHA, RUNTIME_ROLE } from './__fixtures__/plan-review.js';

const ACTIONS_FILE = '0184_plan_user_actions.sql';
/** Role Platform API calls the user's plan actions as. */
const API_ROLE = 'platform_api_plans';
const U = fixture('VA');
const OTHER = fixture('VC');
const AGENT = fixture('VB');
const TABLES = [
  'plan',
  'plan_task',
  'plan_attempt',
  'plan_link',
  'plan_check',
  'plan_review',
  'plan_finding',
  'plan_note',
  'repo_map',
];
const VERSION_SQL = 'SELECT runtime.plan_version($1) AS r';
const APPROVE_SQL = 'SELECT runtime.plan_approve($1, $2) AS r';
const CLEAR_SQL = 'SELECT runtime.plan_clear_risk($1, $2::text[], $3) AS r';
const ACK_SQL = 'SELECT runtime.plan_ack_finding($1, $2) AS r';
const REVIEW_SQL = `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha)
  VALUES ($1, $2, $3, $4, $5)`;
const FINDING_SQL = `INSERT INTO runtime.plan_finding (id, plan_id, user_id, review_id, severity,
    text) VALUES ($1, $2, $3, $4, $5, 'A finding.')`;

type Row = Record<string, unknown>;

interface Plan {
  lead: string;
  id: string;
}

/** Creates a plan of AGENT from a fresh lead task. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const lead = await seedTask(c, U, AGENT);
  const { plan } = await callPlan(c, U, 'create', lead, createArgs(extra));
  return { lead, id: plan.id };
}

/** Runs one statement as Platform API's plan role under `user` and returns its `r`. */
async function api<T>(c: pg.Client, user: string, sql: string, params: unknown[]): Promise<T> {
  await asRole(c, API_ROLE, user);
  return (await c.query<{ r: T }>(sql, params)).rows[0]!.r;
}

/** The version of `plan` as `user` sees it. */
const version = (c: pg.Client, plan: string, user = U): Promise<string | null> =>
  api<string | null>(c, user, VERSION_SQL, [plan]);

/** Approves the current version of `plan` as U. */
async function approve(c: pg.Client, plan: string): Promise<Row> {
  return api<Row>(c, U, APPROVE_SQL, [plan, await version(c, plan)]);
}

/** Expects a user action to refuse with exactly `code`, then restores the transaction. */
async function refused(
  c: pg.Client,
  call: { sql: string; params: unknown[]; user?: string },
  code: string,
): Promise<void> {
  await c.query('SAVEPOINT user_refused');
  await expect(api(c, call.user ?? U, call.sql, call.params)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO user_refused');
}

/** Seeds one finding of `severity` on a new review of `plan`, as the table owner. */
async function seedFinding(c: pg.Client, plan: string, severity: string): Promise<string> {
  const review = randomUlid();
  const id = randomUlid();
  await asOwner(c, U, REVIEW_SQL, [review, plan, U, COMMIT_SHA, BASE_SHA]);
  await asOwner(c, U, FINDING_SQL, [id, plan, U, review, severity]);
  return id;
}

/** Reads one finding row as the table owner. */
async function readFinding(c: pg.Client, id: string): Promise<Row> {
  return (await asOwner(c, U, 'SELECT * FROM runtime.plan_finding WHERE id = $1', [id]))[0]!;
}

const startArgs = (plan: Plan): PlanArgs => ({ plan: plan.id, op: 'start', ids: ['t1'] });
const RISKY = { risk: { deletes_data: true } };
const TWO_FLAGS = { risk: { deletes_data: true, changes_stored_format: true } };

describe.skipIf(!dbUrl)('plan user actions (0184, integration)', () => {
  it('approves a waiting plan once, which lets the lead start a task', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      const call = { fn: 'task_set' as const, taskId: plan.lead, args: startArgs(plan) };
      await expectRefused(c, U, call, 'plan_needs_approval');
      const res = await approve(c, plan.id);
      expect(res['approved_at']).toEqual(expect.any(String));
      const row = await readPlan(c, U, plan.id);
      expect(row['approved_at']).toBeInstanceOf(Date);
      expect(row).toMatchObject({ approval_required: true, tainted: false });
      const started = await callPlan(c, U, 'task_set', plan.lead, startArgs(plan));
      expect(started.plan).toMatchObject({ approved: true });

      const v = await version(c, plan.id);
      await refused(c, { sql: APPROVE_SQL, params: [plan.id, v] }, 'plan_not_waiting');
      const calm = await start(c, { repo_key: 'git.example.org/team/calm' });
      const calmV = await version(c, calm.id);
      await refused(c, { sql: APPROVE_SQL, params: [calm.id, calmV] }, 'plan_not_waiting');
    });
  });

  it('approves only the version the user saw; work in progress does not change it', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      const seen = await version(c, plan.id);
      expect(seen).toMatch(/^[0-9a-f]{32}$/);
      await callPlan(c, U, 'update', plan.lead, { plan: plan.id, add_tasks: [taskItem('t3')] });
      const fresh = await version(c, plan.id);
      expect(fresh).not.toBe(seen);
      await refused(c, { sql: APPROVE_SQL, params: [plan.id, seen] }, 'plan_changed');
      await refused(c, { sql: APPROVE_SQL, params: [plan.id, null] }, 'plan_changed');
      expect((await readPlan(c, U, plan.id))['approved_at']).toBeNull();

      const block = { plan: plan.id, op: 'block', ids: ['t1'], reason: 'Waiting.' };
      await callPlan(c, U, 'task_set', plan.lead, block);
      await callPlan<Row>(c, U, 'note', plan.lead, { plan: plan.id, text: 'A note.' });
      expect(await version(c, plan.id)).toBe(fresh);
      const res = await api<Row>(c, U, APPROVE_SQL, [plan.id, fresh]);
      expect(res['approved_at']).toEqual(expect.any(String));
    });
  });

  it('clears the only risk flag: nothing is left to approve', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      await approve(c, plan.id);
      const v = await version(c, plan.id);
      const res = await api<Row>(c, U, CLEAR_SQL, [plan.id, ['deletes_data'], v]);
      expect(res).toEqual({ risk: { deletes_data: false }, approval_required: false });
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        risk: { deletes_data: false },
        approval_required: false,
        approved_at: null,
        tainted: false,
      });
      const started = await callPlan(c, U, 'task_set', plan.lead, startArgs(plan));
      expect(started.plan).toMatchObject({ approval_required: false });
    });
  });

  it('clears one of two flags and keeps the need and an existing approval', async () => {
    await planTx(async (c) => {
      const plan = await start(c, TWO_FLAGS);
      await approve(c, plan.id);
      const v = await version(c, plan.id);
      const res = await api<Row>(c, U, CLEAR_SQL, [plan.id, ['deletes_data'], v]);
      expect(res).toEqual({
        risk: { deletes_data: false, changes_stored_format: true },
        approval_required: true,
      });
      const row = await readPlan(c, U, plan.id);
      expect(row['approved_at']).toBeInstanceOf(Date);
      expect(row).toMatchObject({ approval_required: true });
    });
  });

  it('refuses a flag that is not set, a bad flag list and a stale version', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      const v = await version(c, plan.id);
      const clear = (flags: unknown, ver: string | null = v) => ({
        sql: CLEAR_SQL,
        params: [plan.id, flags, ver],
      });
      await refused(c, clear(['changes_stored_format']), 'plan_not_waiting');
      await refused(c, clear(['deletes_data', 'changes_public_contract']), 'plan_not_waiting');
      const invalid = [[], null, ['deletes_data', 'deletes_data'], ['unknown'], [null]];
      for (const flags of invalid) await refused(c, clear(flags), 'plan_invalid');
      await refused(c, clear(['deletes_data'], 'stale'), 'plan_changed');
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        risk: { deletes_data: true },
        approval_required: true,
      });
    });
  });

  it('refuses to approve or clear a risk of a shipped or abandoned plan', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      const v = await version(c, plan.id);
      for (const status of ['shipped', 'abandoned']) {
        await asOwner(c, U, 'UPDATE runtime.plan SET status = $2 WHERE id = $1', [plan.id, status]);
        await refused(c, { sql: APPROVE_SQL, params: [plan.id, v] }, 'plan_not_open');
        const params = [plan.id, ['deletes_data'], v];
        await refused(c, { sql: CLEAR_SQL, params }, 'plan_not_open');
      }
      expect(await readPlan(c, U, plan.id)).toMatchObject({ approved_at: null });
    });
  });

  it('acknowledges a finding closed with a reason once, which lets the plan ship', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      for (const t of ['t1', 't2']) await setTaskStatus(c, U, plan.id, t, 'done');
      const blocking = await seedFinding(c, plan.id, 'blocking');
      const minor = await seedFinding(c, plan.id, 'minor');
      const resolve = { plan: plan.id, op: 'resolve', ids: [blocking, minor], reason: 'Covered.' };
      await callPlan<Row>(c, U, 'finding_set', plan.lead, resolve);
      const ship = { fn: 'ship' as const, taskId: plan.lead, args: { plan: plan.id } };
      await expectRefused(c, U, ship, 'plan_finding_open');

      await refused(c, { sql: ACK_SQL, params: [plan.id, minor] }, 'plan_not_waiting');
      const other = await start(c, { repo_key: 'git.example.org/team/other' });
      await refused(c, { sql: ACK_SQL, params: [other.id, blocking] }, 'plan_finding_unknown');
      await refused(c, { sql: ACK_SQL, params: [plan.id, randomUlid()] }, 'plan_finding_unknown');
      expect((await readFinding(c, blocking))['acked_at']).toBeNull();

      const first = await api<Row>(c, U, ACK_SQL, [plan.id, blocking]);
      expect(first['acked_at']).toEqual(expect.any(String));
      // now() does not move inside one transaction, so an earlier time shows the row is kept.
      const earlier = `UPDATE runtime.plan_finding SET acked_at = '2020-01-02T03:04:05Z' WHERE id = $1`;
      await asOwner(c, U, earlier, [blocking]);
      const again = await api<Row>(c, U, ACK_SQL, [plan.id, blocking]);
      expect(again['acked_at']).toMatch(/^2020-01-02/);
      expect(await readFinding(c, blocking)).toMatchObject({ status: 'resolved', tainted: false });
      const res = await callPlan<Row>(c, U, 'ship', plan.lead, { plan: plan.id });
      expect(res).toMatchObject({ plan: { status: 'ready_to_ship' } });
    });
  });

  it('answers plan_not_found to another tenant and to no tenant', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      const finding = await seedFinding(c, plan.id, 'blocking');
      const v = await version(c, plan.id);
      for (const user of [OTHER, NO_TENANT]) {
        expect(await version(c, plan.id, user)).toBeNull();
        await refused(c, { sql: APPROVE_SQL, params: [plan.id, v], user }, 'plan_not_found');
        const params = [plan.id, ['deletes_data'], v];
        await refused(c, { sql: CLEAR_SQL, params, user }, 'plan_not_found');
        await refused(c, { sql: ACK_SQL, params: [plan.id, finding], user }, 'plan_not_found');
      }
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        approved_at: null,
        risk: { deletes_data: true },
      });
    });
  });

  it('lets the role read the nine tables and write none of the plan rows', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await asRole(c, API_ROLE, U);
      for (const table of TABLES) await c.query(`SELECT 1 FROM runtime.${table} LIMIT 1`);
      const seen = await c.query('SELECT id FROM runtime.plan WHERE id = $1', [plan.id]);
      expect(seen.rows).toHaveLength(1);
      const writes: [string, unknown[]][] = [
        ['INSERT INTO runtime.plan (id) VALUES ($1)', [randomUlid()]],
        ['UPDATE runtime.plan SET approved_at = now() WHERE id = $1', [plan.id]],
        ['DELETE FROM runtime.plan WHERE id = $1', [plan.id]],
      ];
      for (const [sql, params] of writes) {
        await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('keeps the agent worker and the runtime from the three functions', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      const finding = await seedFinding(c, plan.id, 'blocking');
      const v = await version(c, plan.id);
      const calls: [string, unknown[]][] = [
        [APPROVE_SQL, [plan.id, v]],
        [CLEAR_SQL, [plan.id, ['deletes_data'], v]],
        [ACK_SQL, [plan.id, finding]],
      ];
      for (const role of [PLAN_ROLE, RUNTIME_ROLE]) {
        await asRole(c, role, U);
        for (const [sql, params] of calls) {
          await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
        }
      }
    });
  });

  it('re-applies 0184 twice in one transaction', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, ACTIONS_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const plan = await start(c, RISKY);
      expect((await approve(c, plan.id))['approved_at']).toEqual(expect.any(String));
    });
  });
});
