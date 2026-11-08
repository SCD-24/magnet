/**
 * /v1/me/preferences over real Postgres RLS (pool = a test role inheriting
 * platform_api_preferences, like the deployed service role): a user's theme is stored and read
 * back, defaults to `auto`, and is never visible to or writable for another user.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { UserPreferences } from '@magnet/api-contract';
import { createPool, migrate, withUserContext } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const TEST_ROLE = 'platform_api_preferences_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_preferences;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;

describe.skipIf(databaseUrl === undefined)('user preferences (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;

  const call = (method: string, user: 'a' | 'b', body?: unknown): Promise<Response> =>
    fetch(`${base}/v1/me/preferences`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const theme = async (user: 'a' | 'b'): Promise<string> =>
    UserPreferences.parse(await (await call('GET', user)).json()).theme;
  const rowCount = (user: string): Promise<number> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query('SELECT count(*)::int AS n FROM runtime.user_preferences');
      return (res.rows[0] as { n: number }).n;
    });

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: userA, b: userB }, userA),
        agents: stubAgents(() => ({})),
        pool: api,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    await server.close();
    await admin.query('DELETE FROM runtime.user_preferences WHERE user_id = ANY($1)', [
      [userA, userB],
    ]);
    await api.end();
    await admin.end();
  });

  it('defaults to auto, stores a theme, and keeps it per user', async () => {
    expect(await theme('a')).toBe('auto');
    expect((await call('PUT', 'a', { theme: 'dark' })).status).toBe(HTTP_OK);
    expect((await call('PUT', 'a', { theme: 'light' })).status).toBe(HTTP_OK);
    expect(await theme('a')).toBe('light');
    expect(await theme('b')).toBe('auto');
    expect(await rowCount(userA)).toBe(1);
    expect(await rowCount(userB)).toBe(0);
  });

  it('refuses a row written for another user', async () => {
    await expect(
      withUserContext(api, userB, (c) =>
        c.query('INSERT INTO runtime.user_preferences (user_id, theme) VALUES ($1, $2)', [
          userA,
          'dark',
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
