import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';
import {
  deleteRevokedSecret,
  getUserSecret,
  insertSecretRequest,
  listUserSecrets,
  markSecretRevoked,
  markSecretSet,
  type SecretInjection,
  updateSecretRouting,
} from './secrets.js';

const PG_CHECK_VIOLATION = '23514';
const HOST = 'api.example.com';
const REQUEST = { name: 'github', host: HOST, scheme: 'bearer' } as const;
const INJECTIONS_MIGRATION = '0303_user_secret_injections.sql';
const INJECTIONS_SQL = `INSERT INTO runtime.user_secret (user_id, name, host, scheme, injections)
  VALUES ($1, 'komodo', $2, $3, $4::jsonb)`;
const MAX_HEADER_NAME = 128;

/** One injection entry; `over` replaces or adds keys. */
const entry = (name: unknown, over: object = {}) => ({ in: 'header', name, secret: true, ...over });
const KEY = entry('X-Api-Key');
const PAIR = [KEY, entry('X-Api-Secret', { secret: false })];
const withSecond = (second: unknown): unknown[] => [KEY, second];

/** Injection lists a `headers` row must not hold, by what is wrong with them. */
const BAD_INJECTIONS: [string, unknown][] = [
  ['no entry', []],
  ['one entry', [KEY]],
  ['five entries', ['a', 'b', 'c', 'd', 'e'].map((n) => entry(n))],
  ['an object, not an array', KEY],
  ['a string, not an array', 'X-Api-Key'],
  ['JSON null', null],
  ['a string entry', withSecond('X-Id')],
  ['an array entry', withSecond(['header', 'X-Id', true])],
  ['a null entry', withSecond(null)],
  ['a value key', withSecond(entry('X-Id', { value: 'not-a-real-value' }))],
  ['an unknown key', withSecond(entry('X-Id', { extra: 1 }))],
  ['no in key', withSecond({ name: 'X-Id', secret: true })],
  ['no name key', withSecond({ in: 'header', secret: true })],
  ['no secret key', withSecond({ in: 'header', name: 'X-Id' })],
  ['in query', withSecond(entry('X-Id', { in: 'query' }))],
  ['a numeric name', withSecond(entry(1))],
  ['an empty name', withSecond(entry(''))],
  ['a name with a space', withSecond(entry('X Id'))],
  ['a name with a colon', withSecond(entry('X-Id:'))],
  ['a name ending in a newline', withSecond(entry('X-Id\n'))],
  ['a non-ASCII name', withSecond(entry('X-\u00c9'))],
  ['a name over the limit', withSecond(entry('a'.repeat(MAX_HEADER_NAME + 1)))],
  ['a string secret flag', withSecond(entry('X-Id', { secret: 'true' }))],
  ['a null secret flag', withSecond(entry('X-Id', { secret: null }))],
  ['names equal but for case', withSecond(entry('x-api-key'))],
  ['no secret entry', PAIR.map((e) => ({ ...e, secret: false }))],
];

describe.skipIf(!dbUrl)('user secrets migration 0086 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  /** Runs `fn` as `role` for `user` in a transaction that is always rolled back. */
  async function asRole(role: string, user: string, fn: () => Promise<void>): Promise<void> {
    await c.query('BEGIN');
    try {
      await asTenant(c, user);
      await c.query(`SET LOCAL ROLE ${role}`);
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  it('stores a pending request with its defaults', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST, reason: 'to read repos' });
      expect(row).toMatchObject({
        user_id: A,
        name: 'github',
        host: HOST,
        scheme: 'bearer',
        status: 'pending',
        reason: 'to read repos',
        header: null,
        username: null,
        set_at: null,
        injections: [],
        path_prefixes: [],
        agent_ids: [],
        unscoped_default: false,
        respect_existing_auth: false,
      });
      expect(await listUserSecrets(c, A)).toEqual([row]);
      expect(await getUserSecret(c, A, row.id)).toEqual(row);
    });
  });

  it('hides one user’s rows from another', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      await asTenant(c, B);
      expect(await listUserSecrets(c, B)).toEqual([]);
      expect(await getUserSecret(c, B, row.id)).toBeNull();
      expect(await markSecretSet(c, B, row.id)).toBeNull();
      await expectDenied(
        c,
        'INSERT INTO runtime.user_secret (user_id, name, host, scheme) VALUES ($1, $2, $3, $4)',
        [A, 'other', 'other.example.com', 'bearer'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('keeps one secret per name and one live secret per host', async () => {
    await asRole('platform_api_secrets', A, async () => {
      // W8 (#45): a secret that lists no agent is nobody's and clashes with nothing, so the
      // host clash needs a common ticked agent.
      const first = await insertSecretRequest(c, { userId: A, ...REQUEST, agentIds: [A] });
      const sql = `INSERT INTO runtime.user_secret (user_id, name, host, scheme, agent_ids)
        VALUES ($1, $2, $3, $4, ARRAY[$1])`;
      await expectDenied(c, sql, [A, 'github', 'new.example.com', 'bearer'], PG_UNIQUE_VIOLATION);
      await expectDenied(c, sql, [A, 'second', HOST, 'bearer'], PG_UNIQUE_VIOLATION);
      await markSecretRevoked(c, A, first.id);
      await c.query(sql, [A, 'second', HOST, 'bearer']);
    });
  });

  it('rejects values outside the name, scheme, status and reason domains', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const sql = `INSERT INTO runtime.user_secret (user_id, name, host, scheme, status, reason)
        VALUES ($1, $2, $3, $4, $5, $6)`;
      const bad = [
        ['Upper', 'bearer', 'pending', null],
        ['a'.repeat(41), 'bearer', 'pending', null],
        ['ok', 'digest', 'pending', null],
        ['ok', 'bearer', 'done', null],
        ['ok', 'bearer', 'pending', 'x'.repeat(501)],
      ];
      for (const [name, scheme, status, reason] of bad) {
        await expectDenied(c, sql, [A, name, HOST, scheme, status, reason], PG_CHECK_VIOLATION);
      }
    });
  });

  it('stores header injections as metadata only, hidden from other users', async () => {
    await asRole('agent_worker_secrets', A, async () => {
      const injections: SecretInjection[] = [
        { in: 'header', name: 'X-Api-Key', secret: true },
        { in: 'header', name: 'X-Api-Secret', secret: false },
      ];
      const request = { userId: A, ...REQUEST, scheme: 'headers', injections } as const;
      const row = await insertSecretRequest(c, request);
      expect(row).toMatchObject({ scheme: 'headers', injections });
      expect(await getUserSecret(c, A, row.id)).toEqual(row);
      expect(await listUserSecrets(c, A)).toEqual([row]);
      await asTenant(c, B);
      expect(await getUserSecret(c, B, row.id)).toBeNull();
      expect((await c.query('SELECT injections FROM runtime.user_secret')).rows).toEqual([]);
    });
  });

  it('accepts four injections with a name at the length limit and every token symbol', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const names = ['a'.repeat(MAX_HEADER_NAME), "!#$%&'*+.^_`|~-", 'X-1', 'X-2'];
      const list = JSON.stringify(names.map((n) => entry(n)));
      expect((await c.query(INJECTIONS_SQL, [A, HOST, 'headers', list])).rowCount).toBe(1);
    });
  });

  it.each(BAD_INJECTIONS)('rejects a headers row with %s', async (_why, injections) => {
    await asRole('platform_api_secrets', A, async () => {
      const params = [A, HOST, 'headers', JSON.stringify(injections)];
      await expectDenied(c, INJECTIONS_SQL, params, PG_CHECK_VIOLATION);
    });
  });

  it('rejects injections on a row of another scheme', async () => {
    await asRole('platform_api_secrets', A, async () => {
      for (const scheme of ['bearer', 'basic', 'header']) {
        for (const injections of [PAIR, {}, null]) {
          const params = [A, HOST, scheme, JSON.stringify(injections)];
          await expectDenied(c, INJECTIONS_SQL, params, PG_CHECK_VIOLATION);
        }
      }
    });
  });

  it('re-applies the injections migration and keeps RLS forced', async () => {
    const sql = await readFile(resolve(migrationsDir, INJECTIONS_MIGRATION), 'utf8');
    await c.query('BEGIN');
    try {
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const table = await c.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE oid = 'runtime.user_secret'::regclass`,
      );
      expect(table.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('lets the worker role insert and read but not update', async () => {
    await asRole('agent_worker_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST, requestedByAgent: A });
      expect(await listUserSecrets(c, A)).toHaveLength(1);
      await expectDenied(
        c,
        "UPDATE runtime.user_secret SET status = 'set' WHERE id = $1",
        [row.id],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(c, 'DELETE FROM runtime.user_secret', [], PG_INSUFFICIENT_PRIVILEGE);
      const routing = { userId: A, secretId: row.id, pathPrefixes: ['/repos'] };
      await expect(updateSecretRouting(c, routing)).rejects.toMatchObject({
        code: PG_INSUFFICIENT_PRIVILEGE,
      });
    });
  });

  it('stores ask_each_time false on insert, even if the input carries the flag (#45)', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const sneaky = { userId: A, ...REQUEST, askEachTime: true };
      const row = await insertSecretRequest(c, sneaky);
      expect(row.ask_each_time).toBe(false);
    });
  });

  it('updateSecretRouting writes ask_each_time alone and keeps the other routing columns', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, {
        ...{ userId: A, ...REQUEST, pathPrefixes: ['/repos'], agentIds: [A] },
        ...{ unscopedDefault: false, respectExistingAuth: true },
      });
      const on = await updateSecretRouting(c, { userId: A, secretId: row.id, askEachTime: true });
      expect(on).toMatchObject({ ...row, ask_each_time: true, updated_at: on?.updated_at });
      const off = await updateSecretRouting(c, { userId: A, secretId: row.id, askEachTime: false });
      expect(off).toMatchObject({ ...row, ask_each_time: false, updated_at: off?.updated_at });
      const other = await updateSecretRouting(c, { userId: A, secretId: row.id, pathPrefixes: [] });
      expect(other).toMatchObject({ ask_each_time: false, path_prefixes: [] });
    });
  });

  it('does not let another tenant change ask_each_time', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      await asTenant(c, B);
      const change = { userId: B, secretId: row.id, askEachTime: true };
      expect(await updateSecretRouting(c, change)).toBeNull();
      await asTenant(c, A);
      expect((await getUserSecret(c, A, row.id))?.ask_each_time).toBe(false);
    });
  });

  it('lets the platform role mark a secret set and then revoked', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      const set = await markSecretSet(c, A, row.id);
      expect(set).toMatchObject({ status: 'set' });
      expect(set?.set_at).toBeInstanceOf(Date);
      expect(await markSecretSet(c, A, row.id)).toBeNull();
      expect(await markSecretRevoked(c, A, row.id)).toMatchObject({ status: 'revoked' });
      expect(await markSecretRevoked(c, A, row.id)).toBeNull();
    });
  });

  it('lists only the rows of a status in SQL, oldest first', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const first = await insertSecretRequest(c, { userId: A, ...REQUEST });
      const set = await insertSecretRequest(c, {
        userId: A,
        ...REQUEST,
        name: 'set',
        host: 'b.io',
      });
      const last = await insertSecretRequest(c, { userId: A, ...REQUEST, name: 'z', host: 'c.io' });
      const marked = await markSecretSet(c, A, set.id);
      expect(await listUserSecrets(c, A, 'pending')).toEqual([first, last]);
      expect(await listUserSecrets(c, A, 'set')).toEqual([marked]);
      expect(await listUserSecrets(c, A, 'revoked')).toEqual([]);
      expect(await listUserSecrets(c, A)).toHaveLength(3);
      await asTenant(c, B);
      expect(await listUserSecrets(c, B, 'pending')).toEqual([]);
    });
  });

  it('lets the platform role delete only revoked rows of its own tenant', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const pending = await insertSecretRequest(c, { userId: A, ...REQUEST });
      expect(await deleteRevokedSecret(c, pending.id)).toBe(false);
      await markSecretSet(c, A, pending.id);
      expect(await deleteRevokedSecret(c, pending.id)).toBe(false);
      expect(await getUserSecret(c, A, pending.id)).toMatchObject({ status: 'set' });
      await markSecretRevoked(c, A, pending.id);
      await asTenant(c, B);
      expect(await deleteRevokedSecret(c, pending.id)).toBe(false);
      await asTenant(c, A);
      expect(await deleteRevokedSecret(c, pending.id)).toBe(true);
      expect(await getUserSecret(c, A, pending.id)).toBeNull();
      expect(await deleteRevokedSecret(c, pending.id)).toBe(false);
    });
  });

  it('has no column that could hold a secret value', async () => {
    const cols = await c.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'runtime' AND table_name = 'user_secret' ORDER BY ordinal_position`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual([
      'id',
      'user_id',
      'name',
      'host',
      'scheme',
      'header',
      'username',
      'status',
      'reason',
      'requested_by_agent',
      'task_id',
      'created_at',
      'updated_at',
      'set_at',
      'path_prefixes',
      'agent_ids',
      'unscoped_default',
      'respect_existing_auth',
      'injections',
      'ask_each_time',
      'allow_unattended',
    ]);
  });

  it('names secrets in the user_tool_defaults check and the purge function', async () => {
    const check = await c.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname = 'user_tool_defaults_tool_id_check'`,
    );
    expect(check.rows[0]?.def).toContain("'secrets'");
    const fn = await c.query<{ src: string }>(
      "SELECT prosrc AS src FROM pg_proc WHERE proname = 'purge_agent'",
    );
    expect(fn.rows[0]?.src).toContain("'secrets'");
  });
});
