import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const REPORT_SQL = `INSERT INTO runtime.feedback_report (id, user_id, kind, text, client)
  VALUES ($1, $2, 'bug', 'it broke', '{"path":"/chat"}')`;
const IDS_SQL = 'SELECT id FROM runtime.feedback_report WHERE id = ANY($1) ORDER BY id';
const LIST_SQL = 'SELECT id FROM runtime.list_feedback_reports($1, $2) WHERE id = ANY($3)';

const reportA = fixture('FA');
const reportB = fixture('FB');
const ROLE = 'platform_api_feedback';

/** One report for A and one for B, written as the role under each tenant. */
async function seed(c: pg.Client): Promise<void> {
  await c.query(`SET LOCAL ROLE ${ROLE}`);
  await asTenant(c, A);
  await c.query(REPORT_SQL, [reportA, A]);
  await asTenant(c, B);
  await c.query(REPORT_SQL, [reportB, B]);
}

async function ids(c: pg.Client, sql: string, params: unknown[]): Promise<string[]> {
  return (await c.query<{ id: string }>(sql, params)).rows.map((r) => r.id);
}

describe.skipIf(!dbUrl)('runtime.feedback_report (0274, integration)', () => {
  it('keeps each user to their own reports', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      expect(await ids(c, IDS_SQL, [[reportA, reportB]])).toEqual([reportA]);
      await expectDenied(c, REPORT_SQL, [fixture('F1'), B], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, 'DELETE FROM runtime.feedback_report', [], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(
        c,
        "UPDATE runtime.feedback_report SET text = 'y'",
        [],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('lists reports across users, newest first and below the cursor, for the role only', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, NO_TENANT);
      const both = [reportA, reportB];
      expect(await ids(c, LIST_SQL, [50, null, both])).toEqual([reportB, reportA]);
      expect(await ids(c, LIST_SQL, [50, reportB, both])).toEqual([reportA]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_service');
      await expectDenied(c, LIST_SQL, [50, null, both], PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
