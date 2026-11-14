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
} from './__fixtures__/db.js';
import { migrate } from './migrate.js';
import {
  deleteRevokedSecret,
  getUserSecret,
  insertSecretRequest,
  listUserSecrets,
  markSecretRevoked,
  markSecretSet,
  updateSecretRouting,
} from './secrets.js';

const PG_CHECK_VIOLATION = '23514';
const HOST = 'api.example.com';
const REQUEST = { name: 'github', host: HOST, scheme: 'bearer' } as const;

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
      const first = await insertSecretRequest(c, { userId: A, ...REQUEST });
      const sql =
        'INSERT INTO runtime.user_secret (user_id, name, host, scheme) VALUES ($1, $2, $3, $4)';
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
