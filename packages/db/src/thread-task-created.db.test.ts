import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, fixture, inTx, lockMigrationDdl } from './__fixtures__/db.js';

const READER = 'platform_api_reader';
/**
 * The read of platform-api's task-created.ts, made with plain row-level security for a history
 * page's endedTasks and a secret list's threadId: each task's task.created, by task id.
 */
const TASK_CREATED_SQL = `SELECT c.id FROM unnest($1::text[]) AS t(task_id)
  CROSS JOIN LATERAL (SELECT e.id FROM event_log.event e
    WHERE e.type = 'task.created' AND e.task_id = t.task_id
    ORDER BY e.user_id, e.task_id, e.id LIMIT 1) c`;
const SEED_SQL = `INSERT INTO event_log.event (id, user_id, task_id, type, payload, occurred_at, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), 'test', 'system')`;
/** $4 events of user $2 and task $3, ids from prefix $1: a long task's model calls. */
const BULK_SQL = `INSERT INTO event_log.event (id, user_id, task_id, type, payload, occurred_at, source, trust)
  SELECT $1::text || lpad(n::text, 5, '0'), $2, $3, 'step.model_call', '{}'::jsonb, now(), 'test', 'system'
    FROM generate_series(1, $4::int) n`;
/** $3 task.created events of user $2, one per task, ids and task ids from prefix $1. */
const TASKS_SQL = `INSERT INTO event_log.event (id, user_id, task_id, type, payload, occurred_at, source, trust)
  SELECT $1::text || lpad(n::text, 5, '0'), $2, $1::text || lpad(n::text, 5, '0'), 'task.created',
         '{"threadId":"t"}'::jsonb, now(), 'test', 'system'
    FROM generate_series(1, $3::int) n`;
/**
 * Events of the task and other tasks of the user: reading the task's events, or the user's
 * task.created events, to find its task.created fails the budget. The task's events are most of
 * the table, so statistics overestimate a task: a filter on task_id alone would scan.
 */
const TASK_EVENTS = 5000;
const OTHER_TASKS = 5000;
/** Index entries one read may return: the task.created of each task asked for, and a few more. */
const READ_BUDGET = 10;
const PLAN_MODES = ['force_custom_plan', 'force_generic_plan'];
/** Sequential scans of event_log.event and index entries read from its task id indexes. */
const READS_SQL = `SELECT pg_stat_get_xact_numscans('event_log.event'::regclass)::int AS "seqScans",
  COALESCE(pg_stat_get_xact_tuples_returned(to_regclass('event_log.event_user_task_created_idx')), 0)::int
    AS "byUser",
  pg_stat_get_xact_tuples_returned('event_log.event_task_id_idx'::regclass)::int AS "byTask",
  pg_stat_get_xact_tuples_returned('event_log.event_user_id_id_idx'::regclass)::int AS "userWalk"`;

interface Reads {
  seqScans: number;
  byUser: number;
  byTask: number;
  userWalk: number;
}

const reads = async (c: pg.Client): Promise<Reads> => (await c.query<Reads>(READS_SQL)).rows[0]!;

/** Runs the task.created read as platform_api_reader with app.user_id = `user`. */
async function createdOf(c: pg.Client, user: string, tasks: string[]): Promise<string[]> {
  await asTenant(c, user);
  await c.query(`SET LOCAL ROLE ${READER}`);
  const res = await c.query<{ id: string }>(TASK_CREATED_SQL, [tasks]);
  await c.query('RESET ROLE');
  return res.rows.map((r) => r.id);
}

describe.skipIf(!dbUrl)('task.created by task id (0231, integration)', () => {
  it("reads one task's task.created by the user-led index, not all of its events", async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      const task = fixture('QT');
      const created = fixture('QC');
      await asTenant(c, A);
      await c.query(SEED_SQL, [created, A, task, 'task.created', '{"threadId":"t"}']);
      await c.query(BULK_SQL, [fixture('QB00000').slice(0, -5), A, task, TASK_EVENTS]);
      await c.query(TASKS_SQL, [fixture('QE00000').slice(0, -5), A, OTHER_TASKS]);
      // Tenant B's task.created of the same task id is never returned to A.
      await asTenant(c, B);
      await c.query(SEED_SQL, [fixture('QD'), B, task, 'task.created', '{"threadId":"t"}']);
      await c.query('ANALYZE event_log.event');
      for (const mode of PLAN_MODES) {
        await c.query(`SET LOCAL plan_cache_mode = ${mode}`);
        const before = await reads(c);
        expect(await createdOf(c, A, [task, fixture('QX')]), mode).toEqual([created]);
        const after = await reads(c);
        expect(after.seqScans - before.seqScans, mode).toBe(0);
        expect(after.userWalk - before.userWalk, mode).toBe(0);
        expect(after.byTask - before.byTask, mode).toBe(0);
        expect(after.byUser - before.byUser, mode).toBeGreaterThan(0);
        expect(after.byUser - before.byUser, mode).toBeLessThan(READ_BUDGET);
      }
    });
  });
});
