import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  dbUrl,
  expectDenied,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import {
  COUNT_SQL,
  PRIVILEGE_SQL,
  agentA2,
  agentB,
  asRole,
  count,
  put,
  seed,
  snapshot,
  threadA,
  threadB,
} from './__fixtures__/decision-record.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = '0355_decision_record_context_read.sql';
const READER = 'memory_engine_reader';
const COLUMNS = ['agent_id', 'created_at', 'id', 'source', 'taint', 'text', 'thread_id', 'user_id'];

describe.skipIf(!dbUrl)('runtime.decision_record context read (0355, integration)', () => {
  it('grants the memory engine SELECT on the eight columns and nothing else', async () => {
    await inTx(async (c) => {
      await seed(c);
      const held = await c.query<{ col: string }>(PRIVILEGE_SQL, [READER]);
      expect(held.rows.map((r) => r.col)).toEqual(COLUMNS.map((name) => name + ':SELECT'));
      const table = await c.query<{ p: string }>(
        `SELECT p FROM unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p
         WHERE has_table_privilege($1, 'runtime.decision_record', p)`,
        [READER],
      );
      expect(table.rows).toEqual([]);
    });
  });

  it('keeps row level security on for the reader: own tenant only, none without one', async () => {
    await inTx(async (c) => {
      await seed(c);
      await put(c, A, threadA, agentA2, 'a');
      await put(c, B, threadB, agentB, 'b');
      await asRole(c, READER, A);
      expect(await c.query(COUNT_SQL, [[threadA]]).then((r) => r.rows[0]?.n)).toBe(1);
      expect(await c.query(COUNT_SQL, [[threadB]]).then((r) => r.rows[0]?.n)).toBe(0);
      await asRole(c, READER, '');
      expect(await c.query(COUNT_SQL, [[threadA, threadB]]).then((r) => r.rows[0]?.n)).toBe(0);
      expect(await count(c, A, [threadA])).toBe(1);
    });
  });

  it('refuses the reader any write', async () => {
    await inTx(async (c) => {
      await seed(c);
      await put(c, A, threadA, agentA2, 'a');
      await asRole(c, READER, A);
      await expectDenied(
        c,
        "UPDATE runtime.decision_record SET text = 'x'",
        [],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(c, 'DELETE FROM runtime.decision_record', [], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('applies twice as the migration role and the second run changes nothing', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
      const who = await c.query<{ rolsuper: boolean }>(
        'SELECT rolsuper FROM pg_roles WHERE rolname = current_user',
      );
      expect(who.rows[0]?.rolsuper).toBe(false);
      const before = await snapshot(c);
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      expect(await snapshot(c)).toEqual(before);
      expect(before.filter((l) => l.startsWith('policy'))).toHaveLength(2);
    });
  });
});
