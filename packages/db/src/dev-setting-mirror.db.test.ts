import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, NO_TENANT, asTenant, dbUrl, fixture } from './__fixtures__/db.js';
import { restoreOldDevSettings } from './__fixtures__/old-dev-settings.js';
import { PLAN_OWNER_ROLE, asOwner, asRole, planTx } from './__fixtures__/plan.js';
import { REPO_KEY, insertRow } from './__fixtures__/repo-checks.js';

/**
 * 0218 dropped the three old settings tables and the mirror; an installation upgrading from
 * before 0207 still runs 0207 with them. Each case runs on that state, rebuilt in its transaction.
 */
const oldTx = (fn: (c: pg.Client) => Promise<void>): Promise<void> =>
  planTx(async (c) => {
    await restoreOldDevSettings(c);
    await fn(c);
  });

const AGENT = fixture('DM1');
const PUT_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, $2, $3, $4, $5::jsonb)
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value`;
const DEL_SQL = 'DELETE FROM runtime.dev_setting WHERE key = $1';
const STORE_SQL = `SELECT scope, scope_id, key, value FROM runtime.dev_setting
  ORDER BY scope, scope_id, key`;
const AGENT_ROW_SQL = 'SELECT require_gate, force_with_lease FROM runtime.dev_agent_setting';
const REPO_ROW_SQL = 'SELECT repo_key, no_checks FROM runtime.repo_setting';
const USER_ROW_SQL = 'SELECT follow_up, follow_up_days FROM runtime.dev_user_setting';
const OLD_TABLES = ['dev_agent_setting', 'repo_setting', 'dev_user_setting'];
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';

type Row = Record<string, unknown>;
type Scope = 'user' | 'agent' | 'repo';

/** Writes one store row of `user` as the owner, as the later Platform API function will. */
async function put(
  c: pg.Client,
  user: string,
  [scope, scopeId]: [Scope, string],
  key: string,
  value: unknown,
): Promise<void> {
  await asRole(c, PLAN_OWNER_ROLE, user);
  await c.query(PUT_SQL, [user, scope, scopeId, key, JSON.stringify(value)]);
}

/** Reads `sql` as the owner under `user`. */
const read = (c: pg.Client, user: string, sql: string): Promise<Row[]> => asOwner(c, user, sql);

/** The store rows of `user`, as [scope, scope_id, key, value]. */
async function store(c: pg.Client, user: string): Promise<unknown[][]> {
  return (await read(c, user, STORE_SQL)).map((r) => [
    r['scope'],
    r['scope_id'],
    r['key'],
    r['value'],
  ]);
}

/** Row counts of the store and the three old tables of `user`. */
async function counts(c: pg.Client, user: string): Promise<number[]> {
  const out: number[] = [];
  for (const t of ['dev_setting', ...OLD_TABLES]) {
    const sql = `SELECT count(*)::int AS n FROM runtime.${t} WHERE user_id = $1`;
    const rows = await asOwner(c, user, sql, [user]);
    out.push(rows[0]!['n'] as number);
  }
  return out;
}

const USER: [Scope, string] = ['user', ''];
const AGENT_SCOPE: [Scope, string] = ['agent', AGENT];
const REPO: [Scope, string] = ['repo', REPO_KEY];

describe.skipIf(!dbUrl)('dev setting mirror (0207, integration)', () => {
  it('copies require_gate and force_with_lease of an agent out, and resets them on delete', async () => {
    await oldTx(async (c) => {
      await put(c, A, AGENT_SCOPE, 'require_gate', true);
      expect(await read(c, A, AGENT_ROW_SQL)).toEqual([
        { require_gate: true, force_with_lease: false },
      ]);
      await put(c, A, AGENT_SCOPE, 'force_with_lease', true);
      expect(await read(c, A, AGENT_ROW_SQL)).toEqual([
        { require_gate: true, force_with_lease: true },
      ]);
      await put(c, A, AGENT_SCOPE, 'force_with_lease', 'yes');
      expect(await read(c, A, AGENT_ROW_SQL)).toEqual([
        { require_gate: true, force_with_lease: false },
      ]);
      await c.query(DEL_SQL, ['require_gate']);
      expect(await read(c, A, AGENT_ROW_SQL)).toEqual([
        { require_gate: false, force_with_lease: false },
      ]);
      expect(await counts(c, A)).toEqual([1, 1, 0, 0]);
    });
  });

  it('copies no_checks of a repository out, and resets it on delete', async () => {
    await oldTx(async (c) => {
      await put(c, A, REPO, 'no_checks', true);
      expect(await read(c, A, REPO_ROW_SQL)).toEqual([{ repo_key: REPO_KEY, no_checks: true }]);
      await c.query(DEL_SQL, ['no_checks']);
      expect(await read(c, A, REPO_ROW_SQL)).toEqual([{ repo_key: REPO_KEY, no_checks: false }]);
    });
  });

  it('copies follow_up and follow_up_days out, 7 for days out of range, and resets them', async () => {
    await oldTx(async (c) => {
      await put(c, A, USER, 'follow_up', false);
      expect(await read(c, A, USER_ROW_SQL)).toEqual([{ follow_up: false, follow_up_days: 7 }]);
      await put(c, A, USER, 'follow_up_days', 12);
      expect(await read(c, A, USER_ROW_SQL)).toEqual([{ follow_up: false, follow_up_days: 12 }]);
      await put(c, A, USER, 'follow_up_days', 45);
      expect(await read(c, A, USER_ROW_SQL)).toEqual([{ follow_up: false, follow_up_days: 7 }]);
      await put(c, A, USER, 'follow_up_days', 12);
      await c.query(DEL_SQL, ['follow_up']);
      await c.query(DEL_SQL, ['follow_up_days']);
      expect(await read(c, A, USER_ROW_SQL)).toEqual([{ follow_up: true, follow_up_days: 7 }]);
    });
  });

  it('writes no old row for another key or another scope', async () => {
    await oldTx(async (c) => {
      await put(c, A, AGENT_SCOPE, 'verify_attempts', 5);
      await put(c, A, USER, 'require_gate', true);
      await put(c, A, AGENT_SCOPE, 'follow_up', false);
      await put(c, A, USER, 'no_checks', true);
      expect(await counts(c, A)).toEqual([4, 0, 0, 0]);
    });
  });

  it('copies an agent row in: INSERT only TRUE columns, UPDATE only changed columns', async () => {
    await oldTx(async (c) => {
      await insertRow(c, A, 'dev_agent_setting', {
        user_id: A,
        agent_id: AGENT,
        require_gate: false,
        force_with_lease: false,
      });
      expect(await store(c, A)).toEqual([]);
      await c.query('UPDATE runtime.dev_agent_setting SET require_gate = true');
      expect(await store(c, A)).toEqual([['agent', AGENT, 'require_gate', true]]);
      await c.query('UPDATE runtime.dev_agent_setting SET require_gate = false');
      expect(await store(c, A)).toEqual([['agent', AGENT, 'require_gate', false]]);
      await c.query('UPDATE runtime.dev_agent_setting SET force_with_lease = true');
      expect(await store(c, A)).toEqual([
        ['agent', AGENT, 'force_with_lease', true],
        ['agent', AGENT, 'require_gate', false],
      ]);
      await c.query('DELETE FROM runtime.dev_agent_setting');
      expect(await store(c, A)).toEqual([]);
      await insertRow(c, A, 'dev_agent_setting', {
        user_id: A,
        agent_id: AGENT,
        require_gate: true,
        force_with_lease: false,
      });
      expect(await store(c, A)).toEqual([['agent', AGENT, 'require_gate', true]]);
    });
  });

  it('keeps a user-level require_gate for an agent whose old row was inserted off', async () => {
    await oldTx(async (c) => {
      const gate = "SELECT runtime.dev_setting_bool($1, $2, NULL, 'require_gate') AS r";
      await put(c, A, USER, 'require_gate', true);
      await insertRow(c, A, 'dev_agent_setting', {
        user_id: A,
        agent_id: AGENT,
        require_gate: false,
        force_with_lease: false,
      });
      expect((await asOwner(c, A, gate, [A, AGENT]))[0]).toEqual({ r: true });
      await c.query('UPDATE runtime.dev_agent_setting SET require_gate = true');
      await c.query('UPDATE runtime.dev_agent_setting SET require_gate = false');
      expect((await asOwner(c, A, gate, [A, AGENT]))[0]).toEqual({ r: false });
    });
  });

  it('copies a repository row in on insert, update and delete', async () => {
    await oldTx(async (c) => {
      await insertRow(c, A, 'repo_setting', { user_id: A, repo_key: REPO_KEY, no_checks: false });
      expect(await store(c, A)).toEqual([['repo', REPO_KEY, 'no_checks', false]]);
      await c.query('UPDATE runtime.repo_setting SET no_checks = true');
      expect(await store(c, A)).toEqual([['repo', REPO_KEY, 'no_checks', true]]);
      await c.query('DELETE FROM runtime.repo_setting');
      expect(await store(c, A)).toEqual([]);
    });
  });

  it('copies a user row in on insert, update and delete', async () => {
    await oldTx(async (c) => {
      await insertRow(c, A, 'dev_user_setting', {
        user_id: A,
        follow_up: false,
        follow_up_days: 9,
      });
      expect(await store(c, A)).toEqual([
        ['user', '', 'follow_up', false],
        ['user', '', 'follow_up_days', 9],
      ]);
      await c.query('UPDATE runtime.dev_user_setting SET follow_up = true, follow_up_days = 30');
      expect(await store(c, A)).toEqual([
        ['user', '', 'follow_up', true],
        ['user', '', 'follow_up_days', 30],
      ]);
      await c.query('DELETE FROM runtime.dev_user_setting');
      expect(await store(c, A)).toEqual([]);
    });
  });

  it('makes one row on each side for one write, with no loop', async () => {
    await oldTx(async (c) => {
      await put(c, A, AGENT_SCOPE, 'require_gate', true);
      await put(c, A, REPO, 'no_checks', true);
      await put(c, A, USER, 'follow_up_days', 3);
      expect(await counts(c, A)).toEqual([3, 1, 1, 1]);
      expect(await store(c, A)).toEqual([
        ['agent', AGENT, 'require_gate', true],
        ['repo', REPO_KEY, 'no_checks', true],
        ['user', '', 'follow_up_days', 3],
      ]);
      await insertRow(c, B, 'dev_agent_setting', {
        user_id: B,
        agent_id: AGENT,
        force_with_lease: true,
      });
      expect(await counts(c, B)).toEqual([1, 1, 0, 0]);
      expect(await read(c, B, AGENT_ROW_SQL)).toEqual([
        { require_gate: false, force_with_lease: true },
      ]);
    });
  });

  it('mirrors nothing either way while app.user_id is empty', async () => {
    await oldTx(async (c) => {
      await asRole(c, PLAN_OWNER_ROLE, NO_TENANT);
      for (const t of ['dev_setting', ...OLD_TABLES]) {
        await c.query(`ALTER TABLE runtime.${t} NO FORCE ROW LEVEL SECURITY`);
      }
      await c.query(PUT_SQL, [A, 'agent', AGENT, 'require_gate', 'true']);
      await c.query(PUT_SQL, [A, 'user', '', 'follow_up', 'false']);
      await c.query(
        `INSERT INTO runtime.repo_setting (user_id, repo_key, no_checks)
        VALUES ($1, $2, true)`,
        [A, REPO_KEY],
      );
      await c.query(
        `INSERT INTO runtime.dev_agent_setting (user_id, agent_id, require_gate)
        VALUES ($1, $2, true)`,
        [B, AGENT],
      );
      expect(await counts(c, A)).toEqual([2, 0, 1, 0]);
      expect(await counts(c, B)).toEqual([0, 1, 0, 0]);
    });
  });

  it('removes a deleted user’s store rows and their old rows, and keeps another user’s', async () => {
    await oldTx(async (c) => {
      for (const u of [A, B]) {
        await asTenant(c, u);
        await c.query(USER_SQL, [u, `dm-${u}`]);
      }
      for (const u of [A, B]) {
        await put(c, u, AGENT_SCOPE, 'require_gate', true);
        await put(c, u, REPO, 'no_checks', true);
        await put(c, u, USER, 'follow_up', false);
        await put(c, u, USER, 'verify_attempts', 4);
      }
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [A]);
      expect(await counts(c, A)).toEqual([0, 0, 0, 0]);
      expect(await counts(c, B)).toEqual([4, 1, 1, 1]);
    });
  });
});
