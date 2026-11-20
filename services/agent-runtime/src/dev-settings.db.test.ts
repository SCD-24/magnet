import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { DEV_SETTING_FALLBACK, loadDevSettings } from './dev-settings.js';

const TIMEOUT_MS = 30_000;
const DATABASE_URL = process.env['DATABASE_URL'];
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts; every transaction here takes it first. */
const MIGRATION_LOCK_KEY = 7_421_001;

/*
 * Settings are written through runtime.dev_setting_put as platform_api_plans and read as
 * runtime_service; every user row is deleted again in afterAll.
 */
describe.skipIf(!DATABASE_URL)('dev settings against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const users: string[] = [];

  const tx = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });

  const seed = async () => {
    const [user, agent] = [ulid(), ulid()];
    users.push(user);
    await tx(user, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `m-${user}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        user,
      ]);
    });
    return { user, agent };
  };

  const put = (user: string, scope: string, scopeId: string, set: Record<string, unknown>) =>
    tx(user, async (c) => {
      await c.query('SET LOCAL ROLE platform_api_plans');
      await c.query('SELECT runtime.dev_setting_put($1, $2, $3::jsonb, $4::jsonb)', [
        scope,
        scopeId,
        JSON.stringify(set),
        '[]',
      ]);
    });

  const load = (s: { user: string; agent: string }) =>
    withUserContext(runtime, s.user, (c) => loadDevSettings(c, s.agent, null));

  afterAll(async () => {
    for (const user of users) {
      await tx(user, async (c) => {
        await c.query('SET LOCAL ROLE runtime_owner');
        await c.query('DELETE FROM runtime.dev_setting WHERE user_id = $1', [user]);
      });
      await tx(user, async (c) => {
        await c.query('DELETE FROM registry.agent WHERE owner_id = $1', [user]);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
      });
    }
    await runtime.end();
    await admin.end();
  }, TIMEOUT_MS);

  it(
    'reads the defaults when nothing is stored',
    async () => {
      expect(await load(await seed())).toEqual(DEV_SETTING_FALLBACK);
    },
    TIMEOUT_MS,
  );

  it(
    'reads the user value, and an agent value wins over it',
    async () => {
      const s = await seed();
      await put(s.user, 'user', '', { wave_width: 6, check_budget: 'off' });
      expect(await load(s)).toMatchObject({ waveWidth: 6, checkBudget: 'off' });
      await put(s.user, 'agent', s.agent, { wave_width: 3 });
      expect(await load(s)).toMatchObject({ waveWidth: 3, checkBudget: 'off' });
    },
    TIMEOUT_MS,
  );
});
