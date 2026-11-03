/**
 * runtime.user_tool_defaults over real Postgres RLS (pool = a test role inheriting
 * platform_api_tool_defaults, like the deployed service role): one user's choice is never
 * visible to another user and a row forged for another user is refused.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { userToolGrants } from './tool-defaults.js';

const databaseUrl = process.env.DATABASE_URL;
const COMPUTER = 'computer';
const TEST_ROLE = 'platform_api_tool_defaults_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_tool_defaults;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const INSERT_SQL = `INSERT INTO runtime.user_tool_defaults (user_id, tool_id, include_in_new_agents)
  VALUES ($1, $2, $3)`;
const COUNT_SQL = 'SELECT count(*)::int AS n FROM runtime.user_tool_defaults';

describe.skipIf(databaseUrl === undefined)('tool defaults RLS (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  const count = (user: string): Promise<number> =>
    withUserContext(
      api,
      user,
      async (c) => (await c.query<{ n: number }>(COUNT_SQL)).rows[0]?.n ?? 0,
    );

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
  });
  afterAll(async () => {
    await admin.query('DELETE FROM runtime.user_tool_defaults WHERE user_id = ANY($1)', [
      [userA, userB],
    ]);
    await api.end();
    await admin.end();
  });

  it('keeps one user choice from the other user and refuses a forged row', async () => {
    await withUserContext(api, userA, (c) => c.query(INSERT_SQL, [userA, COMPUTER, false]));
    expect(await count(userA)).toBe(1);
    expect(await count(userB)).toBe(0);
    expect(await userToolGrants(api, userA)).toHaveLength(DEFAULT_AGENT_TOOLS.length - 1);
    expect(await userToolGrants(api, userB)).toEqual(DEFAULT_AGENT_TOOLS);
    await expect(
      withUserContext(api, userB, (c) => c.query(INSERT_SQL, [userA, 'files', false])),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
