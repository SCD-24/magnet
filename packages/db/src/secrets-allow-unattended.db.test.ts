import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  asTenant,
  dbUrl,
  expectDenied,
  PG_INSUFFICIENT_PRIVILEGE,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';
import { getUserSecret, insertSecretRequest, updateSecretRouting } from './secrets.js';

const MIGRATION = '0345_user_secret_allow_unattended.sql';
const PG_CHECK_VIOLATION = '23514';
const REQUEST = { name: 'github', host: 'api.example.com', scheme: 'bearer' } as const;
const CHECK = 'user_secret_unattended_not_ask';
const GUARD_TYPE = 'policy.secret_unattended_window';

describe.skipIf(!dbUrl)('user secret allow_unattended, migration 0345 (integration)', () => {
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

  it('defaults to false, also for a request that carries the flag', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      expect(row.allow_unattended).toBe(false);
      const sneaky = { userId: A, ...REQUEST, name: 'other', host: 'b.example.com' };
      const flagged = await insertSecretRequest(c, { ...sneaky, allowUnattended: true } as never);
      expect(flagged.allow_unattended).toBe(false);
    });
  });

  it('lets the owner session turn it on and off, keeping the other routing columns', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST, pathPrefixes: ['/repos'] });
      const on = await updateSecretRouting(c, {
        userId: A,
        secretId: row.id,
        allowUnattended: true,
      });
      expect(on).toMatchObject({ allow_unattended: true, ask_each_time: false });
      expect(on?.path_prefixes).toEqual(['/repos']);
      const off = await updateSecretRouting(c, {
        userId: A,
        secretId: row.id,
        allowUnattended: false,
      });
      expect(off).toMatchObject({ allow_unattended: false });
    });
  });

  it('refuses a row where allow_unattended and ask_each_time are both true', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      await updateSecretRouting(c, { userId: A, secretId: row.id, askEachTime: true });
      await c.query('SAVEPOINT sp_one');
      await expect(
        updateSecretRouting(c, { userId: A, secretId: row.id, allowUnattended: true }),
      ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION, constraint: CHECK });
      await c.query('ROLLBACK TO sp_one');
      await c.query('SAVEPOINT sp_both_at_once');
      await expect(
        updateSecretRouting(c, {
          ...{ userId: A, secretId: row.id },
          ...{ allowUnattended: true, askEachTime: true },
        }),
      ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION, constraint: CHECK });
      await c.query('ROLLBACK TO sp_both_at_once');
      // Turning ask_each_time off and the flag on in one change is a legal end state.
      const swapped = await updateSecretRouting(c, {
        ...{ userId: A, secretId: row.id },
        ...{ allowUnattended: true, askEachTime: false },
      });
      expect(swapped).toMatchObject({ allow_unattended: true, ask_each_time: false });
      // And the other way round is refused again.
      await c.query('SAVEPOINT sp_back');
      await expect(
        updateSecretRouting(c, { userId: A, secretId: row.id, askEachTime: true }),
      ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION, constraint: CHECK });
      await c.query('ROLLBACK TO sp_back');
    });
  });

  it('does not let the agent worker role write the column, on insert or update', async () => {
    await asRole('agent_worker_secrets', A, async () => {
      const columns = '(user_id, name, host, scheme, allow_unattended)';
      const sql = `INSERT INTO runtime.user_secret ${columns} VALUES ($1, 'x', 'x.example.com', 'bearer', true)`;
      await expectDenied(c, sql, [A], PG_INSUFFICIENT_PRIVILEGE);
      const ask = `INSERT INTO runtime.user_secret (user_id, name, host, scheme, ask_each_time)
        VALUES ($1, 'y', 'y.example.com', 'bearer', true)`;
      await expectDenied(c, ask, [A], PG_INSUFFICIENT_PRIVILEGE);
      const status = `INSERT INTO runtime.user_secret (user_id, name, host, scheme, status)
        VALUES ($1, 'z', 'z.example.com', 'bearer', 'set')`;
      await expectDenied(c, status, [A], PG_INSUFFICIENT_PRIVILEGE);
      const upd = 'UPDATE runtime.user_secret SET allow_unattended = true WHERE user_id = $1';
      await expectDenied(c, upd, [A], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('still lets the agent worker file a pending request, stored with the flag off', async () => {
    await asRole('agent_worker_secrets', A, async () => {
      const row = await insertSecretRequest(c, {
        ...{ userId: A, ...REQUEST, reason: 'to read repos' },
        ...{ requestedByAgent: A, taskId: null, injections: [] },
      });
      expect(row).toMatchObject({ status: 'pending', allow_unattended: false });
      expect((await getUserSecret(c, A, row.id))?.allow_unattended).toBe(false);
    });
  });

  it('lets the Guard read the column and nothing else new', async () => {
    await asRole('platform_api_secrets', A, async () => {
      await insertSecretRequest(c, { userId: A, ...REQUEST });
    });
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await insertSecretRequest(c, { userId: A, ...REQUEST });
      await c.query('SET LOCAL ROLE policy_owner');
      const read = await c.query(
        "SELECT allow_unattended FROM runtime.user_secret WHERE name = 'github'",
      );
      expect(read.rows).toEqual([{ allow_unattended: false }]);
      await expectDenied(
        c,
        'UPDATE runtime.user_secret SET allow_unattended = true WHERE user_id = $1',
        [A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('is idempotent: applying it again changes nothing', async () => {
    const sql = await readFile(resolve(migrationsDir, MIGRATION), 'utf8');
    await c.query('BEGIN');
    try {
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const check = await c.query<{ n: string }>(
        'SELECT count(*) AS n FROM pg_constraint WHERE conname = $1',
        [CHECK],
      );
      expect(check.rows[0]?.n).toBe('1');
      const col = await c.query<{ column_default: string; is_nullable: string }>(
        `SELECT column_default, is_nullable FROM information_schema.columns
          WHERE table_schema = 'runtime' AND table_name = 'user_secret'
            AND column_name = 'allow_unattended'`,
      );
      expect(col.rows).toEqual([{ column_default: 'false', is_nullable: 'NO' }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('adds the audit event type to the Guard insert policy and keeps the earlier ones', async () => {
    const def = await c.query<{ with_check: string }>(
      "SELECT with_check FROM pg_policies WHERE policyname = 'policy_guard_insert_types'",
    );
    const check = def.rows[0]?.with_check;
    if (check === undefined) return; // the Guard role is not bootstrapped in this database
    for (const type of [
      'policy.decision',
      'policy.pr_approval_changed',
      'tool.outcome',
      GUARD_TYPE,
    ])
      expect(check, type).toContain(`'${type}'`);
    expect(check.split(`'${GUARD_TYPE}'`)).toHaveLength(2);
  });
});
