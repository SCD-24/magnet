import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';
const WRITER = 'platform_api_setups';
const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0176_user_setups.sql', import.meta.url),
  'utf8',
);
const SETUP_SQL = `INSERT INTO runtime.user_setup (user_id, key, title, tools, skills)
  VALUES ($1, $2, $3, $4::jsonb, $5::text[])`;
const ROWS_SQL = 'SELECT key, title FROM runtime.user_setup WHERE user_id = $1 ORDER BY key';
const TEMPLATE_SQL = `INSERT INTO runtime.user_agent_templates
    (user_id, key, builtin, title, description, instructions, setup_key)
  VALUES ($1, $2, true, 't', 'd', 'i', $3)`;
const GRANT = { tool_id: 'files', version: '1', actions: ['read'] };
const TOOLS = JSON.stringify([GRANT]);
const tools = (n: number): string => JSON.stringify(Array.from({ length: n }, () => GRANT));
const skills = (n: number): string[] => Array.from({ length: n }, (_, i) => `skill-${i}`);
const setupKey = (): string => `custom-${randomUlid().toLowerCase()}`;

const asRole = (c: pg.Client, role: string): Promise<unknown> => c.query(`SET LOCAL ROLE ${role}`);

/** User `user`'s saved setups as [key, title]. */
async function setups(c: pg.Client, user = A): Promise<unknown[][]> {
  return (await c.query({ text: ROWS_SQL, values: [user], rowMode: 'array' })).rows;
}

describe.skipIf(!dbUrl)('runtime.user_setup (0176, integration)', () => {
  it('shows a tenant only its own rows', async () => {
    await inTx(async (c) => {
      const key = setupKey();
      await asTenant(c, A);
      await asRole(c, WRITER);
      await c.query(SETUP_SQL, [A, key, 'Mine', TOOLS, []]);
      await expectDenied(
        c,
        SETUP_SQL,
        [B, setupKey(), 'Theirs', TOOLS, []],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      expect(await setups(c)).toEqual([[key, 'Mine']]);
      await asTenant(c, B);
      expect(await setups(c, A)).toEqual([]);
    });
  });

  it('refuses a bad key, title, tools value, 21 tools and 33 skills', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await asRole(c, WRITER);
      const upperUlid = 'custom-01HZY3V6Q8M2N4P5R7S9T0VWXY';
      const denied: unknown[][] = [
        [A, 'general', 'T', TOOLS, []],
        [A, upperUlid, 'T', TOOLS, []],
        [A, setupKey(), '', TOOLS, []],
        [A, setupKey(), 'x'.repeat(81), TOOLS, []],
        [A, setupKey(), 'T', JSON.stringify(GRANT), []],
        [A, setupKey(), 'T', tools(21), []],
        [A, setupKey(), 'T', TOOLS, skills(33)],
      ];
      for (const params of denied) {
        await expectDenied(c, SETUP_SQL, params, PG_CHECK_VIOLATION);
      }
      await c.query(SETUP_SQL, [A, setupKey(), 'x'.repeat(80), tools(20), skills(32)]);
      expect(await setups(c)).toHaveLength(1);
    });
  });

  it('lets platform_api_setups INSERT, UPDATE and DELETE', async () => {
    await inTx(async (c) => {
      const key = setupKey();
      await asTenant(c, A);
      await asRole(c, WRITER);
      await c.query(SETUP_SQL, [A, key, 'Before', TOOLS, ['web-research']]);
      await c.query(`UPDATE runtime.user_setup SET title = 'After' WHERE user_id = $1`, [A]);
      expect(await setups(c)).toEqual([[key, 'After']]);
      await c.query('DELETE FROM runtime.user_setup WHERE user_id = $1', [A]);
      expect(await setups(c)).toEqual([]);
    });
  });

  it('reapplies as a no-op', async () => {
    await inTx(async (c) => {
      const key = setupKey();
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query(SETUP_SQL, [A, key, 'Kept', TOOLS, []]);
      await reapplyMigrationSql(c, MIGRATION_SQL);
      await reapplyMigrationSql(c, MIGRATION_SQL);
      expect(await setups(c)).toEqual([[key, 'Kept']]);
      const checks = await c.query(
        `SELECT count(*)::int AS n FROM pg_constraint
         WHERE conrelid = 'runtime.user_agent_templates'::regclass
           AND pg_get_constraintdef(oid) LIKE '%setup_key%'`,
      );
      expect(checks.rows[0]).toEqual({ n: 1 });
    });
  });
});

describe.skipIf(!dbUrl)('runtime.user_agent_templates.setup_key (0176, integration)', () => {
  it("accepts 'developer' and NULL and refuses 'Bad Key'", async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(TEMPLATE_SQL, [A, 'dev', 'developer']);
      await c.query(TEMPLATE_SQL, [A, 'qa', null]);
      await expectDenied(c, TEMPLATE_SQL, [A, 'pm', 'Bad Key'], PG_CHECK_VIOLATION);
      const rows = await c.query(
        'SELECT key, setup_key FROM runtime.user_agent_templates WHERE user_id = $1 ORDER BY key',
        [A],
      );
      expect(rows.rows).toEqual([
        { key: 'dev', setup_key: 'developer' },
        { key: 'qa', setup_key: null },
      ]);
    });
  });
});
