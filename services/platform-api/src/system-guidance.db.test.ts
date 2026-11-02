/**
 * /v1/me/system-guidance over real Postgres RLS (pool = a test role inheriting
 * platform_api_guidance, like the deployed service role): a user's override is stored and read
 * back, never visible to another user, and `effectiveGuidance` merges it with the defaults.
 * The agent runtime's role can read the table but not write it.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { SYSTEM_GUIDANCE_SECTIONS, SystemGuidanceList } from '@magnet/api-contract/system-guidance';
import { createPool, effectiveGuidance, migrate, withUserContext } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const TEST_ROLE = 'platform_api_guidance_test';
const RUNTIME_ROLE = 'runtime_service';
const KEY = SYSTEM_GUIDANCE_SECTIONS[0]?.key ?? '';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_guidance;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;

describe.skipIf(databaseUrl === undefined)('system guidance (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;

  const call = (method: string, path: string, user: 'a' | 'b', body?: unknown): Promise<Response> =>
    fetch(`${base}/v1/me/system-guidance${path}`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const customized = async (user: 'a' | 'b'): Promise<string[]> => {
    const list = SystemGuidanceList.parse(await (await call('GET', '', user)).json());
    return list.sections.filter((s) => s.customized).map((s) => s.key);
  };
  const rowCount = (user: string): Promise<number> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query('SELECT count(*)::int AS n FROM runtime.user_system_guidance');
      return (res.rows[0] as { n: number }).n;
    });
  const asRuntime = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(admin, user, async (c) => {
      await c.query(`SET LOCAL ROLE ${RUNTIME_ROLE}`);
      return fn(c);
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
    await admin.query('DELETE FROM runtime.user_system_guidance WHERE user_id = ANY($1)', [
      [userA, userB],
    ]);
    await api.end();
    await admin.end();
  });

  it('stores one user override that the other user never sees, then resets it', async () => {
    expect((await call('PUT', `/${KEY}`, 'a', { text: 'mine' })).status).toBe(HTTP_OK);
    expect((await call('PUT', `/${KEY}`, 'a', { text: 'mine, again' })).status).toBe(HTTP_OK);
    expect(await customized('a')).toEqual([KEY]);
    expect(await customized('b')).toEqual([]);
    expect(await rowCount(userA)).toBe(1);
    expect(await rowCount(userB)).toBe(0);
    expect((await call('DELETE', `/${KEY}`, 'b')).status).toBe(HTTP_NO_CONTENT);
    expect(await customized('a')).toEqual([KEY]);
    expect((await call('DELETE', `/${KEY}`, 'a')).status).toBe(HTTP_NO_CONTENT);
    expect(await customized('a')).toEqual([]);
  });

  it('refuses a row written for another user', async () => {
    await expect(
      withUserContext(api, userB, (c) =>
        c.query(
          'INSERT INTO runtime.user_system_guidance (user_id, key, text) VALUES ($1, $2, $3)',
          [userA, KEY, 'forged'],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('lets the runtime role read the effective guidance, scoped to the user, but not write', async () => {
    await call('PUT', `/${KEY}`, 'a', { text: 'mine' });
    const a = await asRuntime(userA, (c) => effectiveGuidance(c, userA, SYSTEM_GUIDANCE_SECTIONS));
    expect(a.find((g) => g.key === KEY)?.text).toBe('mine');
    expect(a).toHaveLength(SYSTEM_GUIDANCE_SECTIONS.length);
    const b = await asRuntime(userB, (c) => effectiveGuidance(c, userB, SYSTEM_GUIDANCE_SECTIONS));
    expect(b.find((g) => g.key === KEY)?.text).toBe(SYSTEM_GUIDANCE_SECTIONS[0]?.defaultText);
    await expect(
      asRuntime(userA, (c) => c.query('DELETE FROM runtime.user_system_guidance')),
    ).rejects.toMatchObject({ code: '42501' });
    await call('DELETE', `/${KEY}`, 'a');
  });
});
