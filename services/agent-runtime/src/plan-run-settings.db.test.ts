import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { loadDevSettings } from './dev-settings.js';
import { planRunStore } from './plan-run-store.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts; every transaction here takes it first. */
const MIGRATION_LOCK_KEY = 7_421_001;
const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);

/*
 * The gate settings of a stored gate come from runtime.dev_settings_for: the agent's own value,
 * else the user's, else false. Rows are seeded in committed transactions that take the migration
 * lock first, the settings are written through the functions platform_api_plans may call, the
 * store is read as runtime_service, and everything is deleted again in afterAll.
 */
describe.skipIf(!DATABASE_URL)('stored gate settings against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const seeded: { user: string; agent: string }[] = [];

  const tx = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });
  const as = <T>(user: string, role: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    tx(user, async (c) => {
      await c.query(`SET LOCAL ROLE ${role}`);
      return fn(c);
    });

  /** A user with one agent and one plan with a stored gate; no setting of any kind. */
  const seed = async () => {
    const [user, agent, plan] = [ulid(), ulid(), ulid()];
    seeded.push({ user, agent });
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
    await as(user, 'runtime_owner', async (c) => {
      await c.query(
        `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status,
           branch, base_sha, base_ref)
         VALUES ($1, $2, $3, 'git.example.org/team/app', 'app', 'do it', 'done', 'open', 'feat/x',
           $4, 'main')`,
        [plan, user, agent, BASE],
      );
      await c.query(
        `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, state, clauses)
         VALUES ($1, $2, $3, 'passed', '[]')`,
        [plan, user, HEAD],
      );
    });
    return { user, agent, plan };
  };

  const setUser = (user: string, values: Record<string, boolean>) =>
    as(user, 'platform_api_plans', (c) =>
      c.query(`SELECT runtime.dev_setting_put('user', '', $1::jsonb, '[]'::jsonb)`, [
        JSON.stringify(values),
      ]),
    );
  const setAgent = (user: string, agent: string, gate: boolean, lease: boolean) =>
    as(user, 'platform_api_plans', (c) =>
      c.query('SELECT runtime.dev_agent_setting_set($1, $2, $3)', [agent, gate, lease]),
    );

  const answer = async (s: { user: string; plan: string }) => {
    const got = await planRunStore(runtime, s.user).storedGate(s.plan);
    return { required: got?.required, forceWithLease: got?.force_with_lease };
  };

  const setAgentRerun = (user: string, agent: string, value: boolean) =>
    as(user, 'platform_api_plans', (c) =>
      c.query(`SELECT runtime.dev_setting_put('agent', $1, $2::jsonb, '[]'::jsonb)`, [
        agent,
        JSON.stringify({ rerun_failed: value }),
      ]),
    );
  const rerunFailed = (s: { user: string; agent: string }) =>
    withUserContext(
      runtime,
      s.user,
      async (c) => (await loadDevSettings(c, s.agent, null)).rerunFailed,
    );

  afterAll(async () => {
    for (const { user, agent } of seeded) {
      await as(user, 'runtime_owner', async (c) => {
        await c.query('DELETE FROM runtime.plan WHERE agent_id = $1', [agent]);
        await c.query('DELETE FROM runtime.dev_setting WHERE user_id = $1', [user]);
        await c.query(`DELETE FROM runtime.dev_setting WHERE scope = 'agent' AND scope_id = $1`, [
          agent,
        ]);
      });
      await tx(user, async (c) => {
        await c.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
      });
    }
    await runtime.end();
    await admin.end();
  }, TIMEOUT_MS);

  it(
    'reads the user-level values for an agent with no row of its own',
    async () => {
      const s = await seed();
      await setUser(s.user, { require_gate: true, force_with_lease: true });
      expect(await answer(s)).toEqual({ required: true, forceWithLease: true });
    },
    TIMEOUT_MS,
  );

  it(
    'lets an agent row of false win over a user-level true',
    async () => {
      const s = await seed();
      await setUser(s.user, { require_gate: true, force_with_lease: true });
      await setAgent(s.user, s.agent, false, false);
      expect(await answer(s)).toEqual({ required: false, forceWithLease: false });
    },
    TIMEOUT_MS,
  );

  it(
    'answers false for both when nothing is set',
    async () => {
      expect(await answer(await seed())).toEqual({ required: false, forceWithLease: false });
    },
    TIMEOUT_MS,
  );

  it(
    'reads rerun_failed: the default on, the user value off, an agent row on winning over it',
    async () => {
      const s = await seed();
      expect(await rerunFailed(s)).toBe(true);
      await setUser(s.user, { rerun_failed: false });
      expect(await rerunFailed(s)).toBe(false);
      await setAgentRerun(s.user, s.agent, true);
      expect(await rerunFailed(s)).toBe(true);
    },
    TIMEOUT_MS,
  );
});
