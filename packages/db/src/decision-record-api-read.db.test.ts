import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, inTx, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  agentA2,
  agentB,
  asRole,
  put,
  seed,
  snapshot,
  threadA,
  threadB,
  PRIVILEGE_SQL,
} from './__fixtures__/decision-record.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = '0356_decision_record_api_read.sql';
const READER = 'platform_api_threads';
const READ_SQL = `SELECT text, taint, source FROM runtime.decision_record
  WHERE user_id = current_setting('app.user_id', true) AND thread_id = $1
  ORDER BY created_at, id LIMIT 50`;
const COLUMNS = ['agent_id', 'created_at', 'id', 'source', 'taint', 'text', 'thread_id', 'user_id'];

describe.skipIf(!dbUrl)('platform_api_threads reads runtime.decision_record (0356)', () => {
  it('holds SELECT on the eight columns and no INSERT, UPDATE or DELETE', async () => {
    await inTx(async (c) => {
      const held = await c.query<{ col: string }>(PRIVILEGE_SQL, [READER]);
      expect(held.rows.map((r) => r.col)).toEqual(COLUMNS.map((n) => `${n}:SELECT`));
      const table = await c.query<{ n: string }>(
        `SELECT p AS n FROM unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p
         WHERE has_table_privilege($1, 'runtime.decision_record', p)`,
        [READER],
      );
      expect(table.rows).toEqual([]);
    });
  });

  it("reads the caller's records only, as the plain API role under forced RLS", async () => {
    await inTx(async (c) => {
      await seed(c);
      await put(c, A, threadA, agentA2, 'a-text', ['web']);
      await put(c, B, threadB, agentB, 'b-text');
      await asRole(c, READER, A);
      const own = await c.query(READ_SQL, [threadA]);
      expect(own.rows).toEqual([{ text: 'a-text', taint: ['web'], source: 'agent' }]);
      const foreign = await c.query(READ_SQL, [threadB]);
      expect(foreign.rows).toEqual([]);
      await asRole(c, READER, B);
      expect((await c.query(READ_SQL, [threadA])).rows).toEqual([]);
      expect((await c.query(READ_SQL, [threadB])).rows).toHaveLength(1);
    });
  });

  it('shows nothing without a tenant', async () => {
    await inTx(async (c) => {
      await seed(c);
      await put(c, A, threadA, agentA2);
      await c.query('RESET ROLE');
      await asTenant(c, '');
      await c.query(`SET LOCAL ROLE ${READER}`);
      expect((await c.query(READ_SQL, [threadA])).rows).toEqual([]);
    });
  });

  it('applies twice and the second run changes nothing', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
      const before = await snapshot(c);
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      expect(await snapshot(c)).toEqual(before);
      const held = await c.query<{ col: string }>(PRIVILEGE_SQL, [READER]);
      expect(held.rows).toHaveLength(COLUMNS.length);
    });
  });
});
