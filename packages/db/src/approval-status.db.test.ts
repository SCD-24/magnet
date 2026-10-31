import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrationsDir } from './migrate.js';

const PG_NOT_NULL_VIOLATION = '23502';
const readMigration = (file: string): string => readFileSync(resolve(migrationsDir, file), 'utf8');
const migrationSql = (): string => readMigration('0021_approval_status_not_null.sql');

const INSERT_DEFAULTED = `INSERT INTO policy.approval (id, user_id, action_hash, risk_class)
  VALUES ($1, $2, '\\x00', 'low')`;
const INSERT_NULL_STATUS = `INSERT INTO policy.approval (id, user_id, status, action_hash, risk_class)
  VALUES ($1, $2, NULL, '\\x00', 'low')`;

async function visibleAs(
  c: pg.Client,
  user: string,
): Promise<{ id: string; status: string | null }[]> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE platform_api_reader');
  try {
    const res = await c.query<{ id: string; status: string | null }>(
      'SELECT id, status FROM policy.approval ORDER BY id',
    );
    return res.rows;
  } finally {
    await c.query('RESET ROLE');
  }
}

describe.skipIf(!dbUrl)('policy.approval.status hardening (0021, requires DATABASE_URL)', () => {
  it('defaults status to pending when omitted', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(INSERT_DEFAULTED, [fixture('1'), A]);
      const res = await c.query<{ status: string }>(
        'SELECT status FROM policy.approval WHERE id = $1',
        [fixture('1')],
      );
      expect(res.rows).toEqual([{ status: 'pending' }]);
    });
  });

  it('rejects an explicit NULL status', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await expectDenied(c, INSERT_NULL_STATUS, [fixture('1'), A], PG_NOT_NULL_VIOLATION);
    });
  });

  it('backfills NULL-status rows, restores NOT NULL, FORCE RLS and a validated CHECK', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query('ALTER TABLE policy.approval ALTER COLUMN status DROP NOT NULL');
      await c.query(INSERT_NULL_STATUS, [fixture('1'), A]);
      await asTenant(c, B);
      await c.query(INSERT_NULL_STATUS, [fixture('2'), B]);
      await reapplyMigrationSql(c, migrationSql());

      expect(await visibleAs(c, A)).toEqual([{ id: fixture('1'), status: 'pending' }]);
      expect(await visibleAs(c, B)).toEqual([{ id: fixture('2'), status: 'pending' }]);

      const col = await c.query<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'policy' AND table_name = 'approval' AND column_name = 'status'`,
      );
      expect(col.rows).toEqual([{ is_nullable: 'NO' }]);
      const force = await c.query<{ relforcerowsecurity: boolean }>(
        "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'policy.approval'::regclass",
      );
      expect(force.rows).toEqual([{ relforcerowsecurity: true }]);
      const check = await c.query<{ convalidated: boolean }>(
        `SELECT convalidated FROM pg_constraint
         WHERE conname = 'approval_status_check' AND conrelid = 'policy.approval'::regclass`,
      );
      expect(check.rows).toEqual([{ convalidated: true }]);
    });
  });

  it('keeps tenant isolation for defaulted approvals', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(INSERT_DEFAULTED, [fixture('1'), A]);
      await asTenant(c, B);
      await c.query(INSERT_DEFAULTED, [fixture('2'), B]);
      expect(await visibleAs(c, B)).toEqual([{ id: fixture('2'), status: 'pending' }]);
      expect(await visibleAs(c, A)).toEqual([{ id: fixture('1'), status: 'pending' }]);
    });
  });
});

const SIGNALLED_FILE = '0068_approval_signalled.sql';
const FUTURE_SECS = 3600;
const EXPIRED_SECS = -60;
const PAST_GRACE_SECS = 120;
const INSIDE_GRACE_SECS = 5;
const MAX_LIMIT = 500;
const BULK_ROWS = MAX_LIMIT + 1;
const DEFAULT_LIMIT = 100;

const INSERT_DECIDED = `INSERT INTO policy.approval
  (id, user_id, task_id, status, expires_at, decided_at, signalled_at, action_hash, risk_class)
  VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::int),
    now() - make_interval(secs => $6::int), CASE WHEN $7::boolean THEN now() END, '\\x00', 'low')`;
const INSERT_BULK = `INSERT INTO policy.approval
  (id, user_id, status, expires_at, decided_at, action_hash, risk_class)
  SELECT $1 || lpad(i::text, 6, '0'), $2, 'approved', now() + interval '1 hour',
    now() - interval '2 minutes', '\\x00', 'low'
  FROM generate_series(1, $3::int) AS i`;

interface Seed {
  id: string;
  user?: string;
  status?: string;
  expiresIn?: number;
  decidedAgo?: number | null;
  signalled?: boolean;
}

async function seed(c: pg.Client, s: Seed): Promise<void> {
  const user = s.user ?? A;
  await asTenant(c, user);
  await c.query(INSERT_DECIDED, [
    s.id,
    user,
    fixture('T'),
    s.status ?? 'approved',
    s.expiresIn ?? FUTURE_SECS,
    s.decidedAgo === undefined ? PAST_GRACE_SECS : s.decidedAgo,
    s.signalled ?? false,
  ]);
}

async function sweep(c: pg.Client, limit: number): Promise<Record<string, string>[]> {
  await c.query('SET LOCAL ROLE policy_owner');
  try {
    const res = await c.query<Record<string, string>>(
      'SELECT * FROM policy.unsignalled_approvals($1)',
      [limit],
    );
    return res.rows;
  } finally {
    await c.query('RESET ROLE');
  }
}

async function swept(c: pg.Client, ids: string[]): Promise<string[]> {
  const rows = await sweep(c, MAX_LIMIT);
  return rows.map((r) => r['id'] as string).filter((id) => ids.includes(id));
}

describe.skipIf(!dbUrl)('policy.approval.signalled_at sweep (0068, requires DATABASE_URL)', () => {
  it('adds signalled_at, the sweep function with its owner and grants', async () => {
    await inTx(async (c) => {
      const col = await c.query(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = 'policy'
         AND table_name = 'approval' AND column_name = 'signalled_at'`,
      );
      expect(col.rows).toEqual([{ data_type: 'timestamp with time zone' }]);
      const meta = await c.query(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
                has_function_privilege('policy_owner', p.oid, 'EXECUTE') AS owner_exec,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_proc p WHERE p.oid = 'policy.unsignalled_approvals(int)'::regprocedure`,
      );
      expect(meta.rows).toEqual([
        { owner: 'policy_owner', definer: true, owner_exec: true, public_exec: false },
      ]);
    });
  });

  it('keeps a tenant session from reading another user approvals', async () => {
    await inTx(async (c) => {
      await seed(c, { id: fixture('1'), user: B });
      await asTenant(c, A);
      const other = await c.query('SELECT id FROM policy.approval WHERE id = $1', [fixture('1')]);
      expect(other.rows).toEqual([]);
      await asTenant(c, B);
      const res = await c.query('SELECT id FROM policy.approval WHERE id = $1', [fixture('1')]);
      expect(res.rows).toEqual([{ id: fixture('1') }]);
    });
  });

  it('returns decided, unsignalled approvals across users', async () => {
    await inTx(async (c) => {
      await seed(c, { id: fixture('1'), user: A, status: 'approved' });
      await seed(c, { id: fixture('2'), user: B, status: 'denied' });
      await asTenant(c, fixture('Z'));
      const rows = (await sweep(c, MAX_LIMIT)).filter((r) =>
        [fixture('1'), fixture('2')].includes(r['id'] as string),
      );
      expect(rows).toEqual([
        { id: fixture('1'), user_id: A, task_id: fixture('T'), status: 'approved' },
        { id: fixture('2'), user_id: B, task_id: fixture('T'), status: 'denied' },
      ]);
    });
  });

  it('excludes pending, signalled, expired and in-grace approvals', async () => {
    await inTx(async (c) => {
      await seed(c, { id: fixture('1'), status: 'pending', decidedAgo: null });
      await seed(c, { id: fixture('2'), signalled: true });
      await seed(c, { id: fixture('3'), expiresIn: EXPIRED_SECS });
      await seed(c, { id: fixture('4'), decidedAgo: INSIDE_GRACE_SECS });
      await seed(c, { id: fixture('5') });
      const ids = [1, 2, 3, 4, 5].map((n) => fixture(String(n)));
      expect(await swept(c, ids)).toEqual([fixture('5')]);
    });
  });

  it('clamps the limit to between 1 and 500', async () => {
    await inTx(async (c) => {
      await seed(c, { id: fixture('1') });
      await seed(c, { id: fixture('2') });
      await asTenant(c, A);
      await c.query(INSERT_BULK, [A.slice(0, A.length - 6), A, BULK_ROWS]);
      expect(await sweep(c, 0)).toHaveLength(1);
      expect(await sweep(c, -DEFAULT_LIMIT)).toHaveLength(1);
      expect(await sweep(c, DEFAULT_LIMIT)).toHaveLength(DEFAULT_LIMIT);
      expect(await sweep(c, MAX_LIMIT * 2)).toHaveLength(MAX_LIMIT);
    });
  });

  it('is idempotent when 0068 is applied again', async () => {
    await inTx(async (c) => {
      await reapplyMigrationSql(c, readMigration(SIGNALLED_FILE));
      await seed(c, { id: fixture('1') });
      expect(await swept(c, [fixture('1')])).toEqual([fixture('1')]);
    });
  });
});
