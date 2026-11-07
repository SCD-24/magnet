import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  COMPUTER_CONTROL_CHANGED_EVENT,
  EVENT_TYPES,
  INTERNAL_EVENT_TYPES,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate, migrationsDir } from './migrate.js';
import {
  A,
  B,
  EVENT_SQL,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_SQL = readFileSync(resolve(migrationsDir, '0115_brain.sql'), 'utf8');
const PG_CHECK_VIOLATION = '23514';
const LESSON = fixture('N1');
const ROW_ID = fixture('R1');
const LIST_SQL = 'SELECT user_id FROM brain.list_enabled_users(1000)';

const SETTING_SQL = 'INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, $2, $3)';
const LESSON_SQL = `INSERT INTO brain.lesson (id, user_id, tool, shape_key, error_class, kind, state)
  VALUES ($1, $2, 'shell', 'git clone', 'exit:128', $3, $4)`;
const BASE_RATE_SQL = `INSERT INTO brain.base_rate (user_id, key_level, key, window_start)
  VALUES ($1, $2, 'git', now())`;
const SERVED_SQL = `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage, mode)
  VALUES ($1, $2, $2, $2, $3, $4, $5)`;

/** One insert per brain table, each taking (user_id) and writing a row owned by it. */
const TABLE_INSERTS: readonly { table: string; sql: string; params: (u: string) => unknown[] }[] = [
  { table: 'brain.setting', sql: SETTING_SQL, params: (u) => [u, null, 'shadow'] },
  {
    table: 'brain.job_state',
    sql: 'INSERT INTO brain.job_state (user_id) VALUES ($1)',
    params: (u) => [u],
  },
  { table: 'brain.base_rate', sql: BASE_RATE_SQL, params: (u) => [u, 'program'] },
  { table: 'brain.lesson', sql: LESSON_SQL, params: (u) => [LESSON, u, 'fix', 'candidate'] },
  {
    table: 'brain.lesson_evidence',
    sql: `INSERT INTO brain.lesson_evidence
        (id, user_id, lesson_id, task_id, event_id, outcome, occurred_at)
        VALUES ($1, $2, $3, $2, $2, 'worked', now())`,
    params: (u) => [ROW_ID, u, LESSON],
  },
  {
    table: 'brain.served',
    sql: SERVED_SQL,
    params: (u) => [ROW_ID, u, LESSON, 'after_error', 'shadow'],
  },
  {
    table: 'brain.threshold',
    sql: "INSERT INTO brain.threshold (user_id, name, value, floor, ceiling) VALUES ($1, 'serve', 0.5, 0.1, 0.9)",
    params: (u) => [u],
  },
  {
    table: 'brain.threshold_change',
    sql: "INSERT INTO brain.threshold_change (id, user_id, name, old_value, new_value, reason, kind) VALUES ($1, $2, 'serve', 0.5, 0.6, 'tuned', 'tuned')",
    params: (u) => [ROW_ID, u],
  },
  {
    table: 'brain.lesson_link',
    sql: "INSERT INTO brain.lesson_link (id, user_id, fix, error_class, member_lessons) VALUES ($1, $2, '{}'::jsonb, 'exit:1', ARRAY['a'])",
    params: (u) => [ROW_ID, u],
  },
];

/** Types the brain_reader_event_types policy admits to memory_engine_reader (0115, 0124). */
const BRAIN_READABLE: readonly string[] = [
  EVENT_TYPES.toolOutcome,
  EVENT_TYPES.taskCompleted,
  EVENT_TYPES.taskFailed,
  EVENT_TYPES.approvalDecided,
  COMPUTER_CONTROL_CHANGED_EVENT,
  EVENT_TYPES.taskFeedback,
];
const BRAIN_DENIED = [
  ...[...INTERNAL_EVENT_TYPES].filter((t) => !BRAIN_READABLE.includes(t)),
  'policy.decision',
  'webhook.received',
];

const sorted = (types: readonly string[]): string[] =>
  [...types].sort((x, y) => x.localeCompare(y));

/** Seeds one tenant-A event per type; returns the types memory_engine_reader sees as `tenant`. */
async function readerVisibleTypes(c: pg.Client, tenant: string): Promise<string[]> {
  const types = [...new Set([...BRAIN_READABLE, ...BRAIN_DENIED])];
  const ids = types.map(() => randomUlid());
  await asTenant(c, A);
  for (const [i, type] of types.entries()) {
    await c.query(EVENT_SQL, [ids[i], A, type, null]);
  }
  await asTenant(c, tenant);
  await c.query('SET LOCAL ROLE memory_engine_reader');
  const res = await c.query<{ type: string }>(
    'SELECT type FROM event_log.event WHERE id = ANY($1)',
    [ids],
  );
  await c.query('RESET ROLE');
  return sorted(res.rows.map((r) => r.type));
}

describe.skipIf(!dbUrl)('0115_brain (integration)', () => {
  it('re-applies as a no-op', async () => {
    await migrate(dbUrl);
    expect(await migrate(dbUrl)).toEqual([]);
    await inTx(async (c) => {
      await reapplyMigrationSql(c, MIGRATION_SQL);
      await reapplyMigrationSql(c, MIGRATION_SQL);
    });
  });

  it('keeps every brain table tenant-isolated under brain_writer', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE brain_writer');
      for (const t of TABLE_INSERTS) await c.query(t.sql, t.params(A));
      await asTenant(c, B);
      for (const t of TABLE_INSERTS) {
        const res = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t.table}`);
        expect(res.rows[0]?.n, t.table).toBe(0);
        const del = await c.query(`DELETE FROM ${t.table}`);
        expect(del.rowCount, t.table).toBe(0);
      }
      // B's context cannot write a row carrying A's user_id (WITH CHECK).
      await expectDenied(c, SETTING_SQL, [A, fixture('G1'), 'on'], PG_INSUFFICIENT_PRIVILEGE);
      await asTenant(c, A);
      for (const t of TABLE_INSERTS) {
        const res = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t.table}`);
        expect(res.rows[0]?.n, t.table).toBe(1);
      }
    });
  });

  it('allows one setting per user and agent, with NULL as the user default', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(SETTING_SQL, [A, null, 'off']);
      await c.query(SETTING_SQL, [A, fixture('G1'), 'on']);
      await expectDenied(c, SETTING_SQL, [A, null, 'shadow'], '23505');
      await expectDenied(c, SETTING_SQL, [A, fixture('G1'), 'shadow'], '23505');
    });
  });

  it('rejects bad mode, key_level, kind, state and stage values', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(LESSON_SQL, [LESSON, A, 'fix', 'active']);
      const bad: [string, unknown[]][] = [
        [SETTING_SQL, [A, null, 'always']],
        [BASE_RATE_SQL, [A, 'flag']],
        [LESSON_SQL, [fixture('N2'), A, 'tip', 'candidate']],
        [LESSON_SQL, [fixture('N3'), A, 'fix', 'pinned']],
        [SERVED_SQL, [fixture('S1'), A, LESSON, 'at_start', 'shadow']],
        [SERVED_SQL, [fixture('S2'), A, LESSON, 'after_error', 'off']],
      ];
      for (const [sql, params] of bad) await expectDenied(c, sql, params, PG_CHECK_VIOLATION);
    });
  });

  it('lists enabled users across tenants for brain_writer only', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(SETTING_SQL, [A, null, 'off']);
      await c.query(SETTING_SQL, [A, fixture('G1'), 'shadow']);
      await asTenant(c, B);
      await c.query(SETTING_SQL, [B, null, 'off']);
      await asTenant(c, NO_TENANT);
      await c.query('SET LOCAL ROLE brain_writer');
      const ids = (await c.query<{ user_id: string }>(LIST_SQL)).rows.map((r) => r.user_id);
      expect(ids).toContain(A);
      expect(ids).not.toContain(B);
      for (const role of ['memory_engine_reader', 'platform_api_reader', 'runtime_service']) {
        await c.query('RESET ROLE');
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, LIST_SQL, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('admits only the learned event types to memory_engine_reader, own tenant only', async () => {
    await inTx(async (c) => {
      expect(await readerVisibleTypes(c, A)).toEqual(sorted(BRAIN_READABLE));
    });
    await inTx(async (c) => {
      expect(await readerVisibleTypes(c, B)).toEqual([]);
    });
  });
});
