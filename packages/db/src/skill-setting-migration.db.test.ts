import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';
const WRITER = 'platform_api_skills';
const READERS = ['agent_worker_skills', 'runtime_service'] as const;
const KEY = 'triage-inbox';
const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0175_skill_setting_and_builtin_keys.sql', import.meta.url),
  'utf8',
);
const SETTING_SQL = `INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled, source)
  VALUES ($1, $2, $3, $4, $5)`;
const OPTOUT_SQL =
  'INSERT INTO runtime.agent_skill_optouts (user_id, agent_id, skill_key) VALUES ($1, $2, $3)';
const OPTIN_SQL =
  'DELETE FROM runtime.agent_skill_optouts WHERE user_id = $1 AND agent_id = $2 AND skill_key = $3';
const ROWS_SQL = `SELECT agent_id, skill_key, enabled, source FROM runtime.skill_setting
  WHERE user_id = $1 ORDER BY skill_key`;

const asRole = (c: pg.Client, role: string): Promise<unknown> => c.query(`SET LOCAL ROLE ${role}`);

/**
 * Runs `fn` in a transaction that is always rolled back, holding the migration lock first: other
 * files re-apply migration 0175, which locks skill_setting and then agent_skill_optouts, while an
 * opt-out insert here locks them in the opposite order through the mirror trigger.
 */
function lockedTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await fn(c);
  });
}

/** User `user`'s skill_setting rows as [agent_id, skill_key, enabled, source]. */
async function settings(c: pg.Client, user = A): Promise<unknown[][]> {
  return (await c.query({ text: ROWS_SQL, values: [user], rowMode: 'array' })).rows;
}

describe.skipIf(!dbUrl)('runtime.skill_setting (0175, integration)', () => {
  it('copies each opt-out once as an enabled=false user row', async () => {
    await lockedTx(async (c) => {
      const agent = randomUlid();
      await asTenant(c, A);
      await c.query(OPTOUT_SQL, [A, agent, KEY]);
      // The pre-0175 state: the opt-out exists and nothing mirrored it.
      await c.query('DELETE FROM runtime.skill_setting WHERE user_id = $1', [A]);

      await reapplyMigrationSql(c, MIGRATION_SQL);
      expect(await settings(c)).toEqual([[agent, KEY, false, 'user']]);

      await reapplyMigrationSql(c, MIGRATION_SQL);
      expect(await settings(c)).toEqual([[agent, KEY, false, 'user']]);
    });
  });

  it('isolates rows per tenant', async () => {
    await lockedTx(async (c) => {
      await asTenant(c, A);
      await asRole(c, WRITER);
      await c.query(SETTING_SQL, [A, null, KEY, false, 'user']);
      await expectDenied(c, SETTING_SQL, [B, null, KEY, false, 'user'], PG_INSUFFICIENT_PRIVILEGE);
      await asTenant(c, B);
      expect(await settings(c, A)).toEqual([]);
    });
  });

  it('lets the readers SELECT but not INSERT', async () => {
    await lockedTx(async (c) => {
      await asTenant(c, A);
      await c.query(SETTING_SQL, [A, null, KEY, true, 'user']);
      for (const role of READERS) {
        await asRole(c, role);
        expect(await settings(c)).toEqual([[null, KEY, true, 'user']]);
        await expectDenied(
          c,
          SETTING_SQL,
          [A, randomUlid(), KEY, false, 'user'],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('lets platform_api_skills INSERT, UPDATE and DELETE', async () => {
    await lockedTx(async (c) => {
      const agent = randomUlid();
      await asTenant(c, A);
      await asRole(c, WRITER);
      await c.query(SETTING_SQL, [A, agent, KEY, false, 'setup']);
      await c.query('UPDATE runtime.skill_setting SET enabled = true WHERE user_id = $1', [A]);
      expect(await settings(c)).toEqual([[agent, KEY, true, 'setup']]);
      await c.query('DELETE FROM runtime.skill_setting WHERE user_id = $1', [A]);
      expect(await settings(c)).toEqual([]);
    });
  });

  it('holds one row per user default and per agent, and no setup-sourced default', async () => {
    await lockedTx(async (c) => {
      const agent = randomUlid();
      await asTenant(c, A);
      await c.query(SETTING_SQL, [A, null, KEY, false, 'user']);
      await c.query(SETTING_SQL, [A, agent, KEY, false, 'setup']);
      await expectDenied(c, SETTING_SQL, [A, null, KEY, true, 'user'], PG_UNIQUE_VIOLATION);
      await expectDenied(c, SETTING_SQL, [A, agent, KEY, true, 'user'], PG_UNIQUE_VIOLATION);
      await expectDenied(c, SETTING_SQL, [A, null, 'other', true, 'setup'], PG_CHECK_VIOLATION);
    });
  });

  it('mirrors an opt-out insert and delete into skill_setting', async () => {
    await lockedTx(async (c) => {
      const agent = randomUlid();
      await asTenant(c, A);
      await asRole(c, WRITER);
      await c.query(OPTOUT_SQL, [A, agent, KEY]);
      expect(await settings(c)).toEqual([[agent, KEY, false, 'user']]);
      await c.query(OPTIN_SQL, [A, agent, KEY]);
      expect(await settings(c)).toEqual([]);
    });
  });

  it('keeps a setup row and an explicit on when the opt-out is deleted', async () => {
    await lockedTx(async (c) => {
      const agent = randomUlid();
      await asTenant(c, A);
      await asRole(c, WRITER);
      await c.query(OPTOUT_SQL, [A, agent, 'a-setup']);
      await c.query(OPTOUT_SQL, [A, agent, 'b-on']);
      await c.query(
        `UPDATE runtime.skill_setting SET source = 'setup' WHERE user_id = $1 AND skill_key = 'a-setup'`,
        [A],
      );
      await c.query(
        `UPDATE runtime.skill_setting SET enabled = true WHERE user_id = $1 AND skill_key = 'b-on'`,
        [A],
      );

      await c.query(OPTIN_SQL, [A, agent, 'a-setup']);
      await c.query(OPTIN_SQL, [A, agent, 'b-on']);

      expect(await settings(c)).toEqual([
        [agent, 'a-setup', false, 'setup'],
        [agent, 'b-on', true, 'user'],
      ]);
    });
  });
});
