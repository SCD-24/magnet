import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, migrationsDir } from './migrate.js';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  lockMigrationDdl,
  randomUlid,
} from './__fixtures__/db.js';

const LOGIN = 'magnet_policy_guard';
const MIGRATION_FILE = '0108_policy_guard_login.sql';
const MIGRATION_SQL = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
const GUARD_SOURCE = 'policy-guard';
const GUARD_TRUST = 'system';
const PASSWORD_BYTES = 24;
const RLS_DENIED =
  /new row violates row-level security policy "policy_guard_insert_types" for table "event"/;
const NOT_OWNER = /must be owner of table event/;
const NO_TABLE_PRIVILEGE = /permission denied for table event/;
const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;

/** The event types 0108 lets the login insert, read from the migration's `type IN (...)` list. */
function guardTypes(): string[] {
  const list = /type IN \(([^)]*)\)/.exec(MIGRATION_SQL)?.[1] ?? '';
  return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
}
const GUARD_TYPES = guardTypes();

/** Creates the login, or rotates the password of one this suite created, and returns it. */
async function provisionLogin(admin: pg.Client, exists: boolean): Promise<string> {
  const password = randomBytes(PASSWORD_BYTES).toString('hex');
  const literal = admin.escapeLiteral(password);
  await admin.query('BEGIN');
  try {
    await lockMigrationDdl(admin);
    // No self-grant: the migrator must not inherit the login, or the RESTRICTIVE policy binds it.
    await admin.query("SET LOCAL createrole_self_grant = ''");
    const verb = exists ? 'ALTER' : 'CREATE';
    await admin.query(`${verb} ROLE ${LOGIN} LOGIN PASSWORD ${literal}`);
    if (!exists) await admin.query(MIGRATION_SQL);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
  return password;
}

/**
 * The login's password: POLICY_GUARD_DB_PASSWORD for a bootstrapped login; otherwise a runtime
 * password on a login this suite creates (and re-applies 0108 for) or created on an earlier run.
 */
async function loginPassword(admin: pg.Client): Promise<string> {
  const res = await admin.query<{ exists: boolean; admin: boolean }>(
    `SELECT true AS exists, pg_has_role(current_user, oid, 'MEMBER WITH ADMIN OPTION') AS admin
       FROM pg_roles WHERE rolname = $1`,
    [LOGIN],
  );
  const row = res.rows[0];
  const fromEnv = process.env['POLICY_GUARD_DB_PASSWORD'];
  if (row?.exists && fromEnv) return fromEnv;
  if (!row?.exists || row.admin) return provisionLogin(admin, Boolean(row?.exists));
  throw new Error(`${LOGIN} exists; set POLICY_GUARD_DB_PASSWORD to its password`);
}

/** Connection URL of the login, on the same database as DATABASE_URL. */
function loginUrl(password: string): string {
  const url = new URL(dbUrl);
  url.username = LOGIN;
  url.password = password;
  return url.toString();
}

/** Asserts `sql` fails with insufficient_privilege and `message`, keeping the transaction usable. */
async function expectRefused(
  c: pg.Client,
  sql: string,
  params: unknown[],
  message: RegExp,
): Promise<void> {
  await c.query('SAVEPOINT refused');
  await expect(c.query(sql, params)).rejects.toMatchObject({
    code: PG_INSUFFICIENT_PRIVILEGE,
    message: expect.stringMatching(message) as unknown,
  });
  await c.query('ROLLBACK TO refused');
}

describe.skipIf(!dbUrl)('magnet_policy_guard login privilege boundary (0108, integration)', () => {
  let admin: pg.Client;
  let guard: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    admin = new pg.Client({ connectionString: dbUrl });
    await admin.connect();
    guard = new pg.Client({ connectionString: loginUrl(await loginPassword(admin)) });
    await guard.connect();
  });

  afterAll(async () => {
    await guard?.end();
    await admin?.end();
  });

  /** Runs `fn` on the login's connection in a transaction that is always rolled back. */
  async function asGuard(fn: (c: pg.Client) => Promise<void>): Promise<void> {
    await guard.query('BEGIN');
    try {
      await asTenant(guard, A);
      await fn(guard);
    } finally {
      await guard.query('ROLLBACK');
    }
  }

  it('connects as the login itself, not through the migrator', async () => {
    const res = await guard.query<{ s: string; c: string }>(
      'SELECT session_user AS s, current_user AS c',
    );
    expect(res.rows[0]).toEqual({ s: LOGIN, c: LOGIN });
  });

  it('cannot alter, disable the append-only trigger on, update or delete event_log.event', async () => {
    await asGuard(async (c) => {
      await expectRefused(c, 'ALTER TABLE event_log.event ADD COLUMN x int', [], NOT_OWNER);
      await expectRefused(
        c,
        'ALTER TABLE event_log.event DISABLE TRIGGER event_no_update_delete',
        [],
        NOT_OWNER,
      );
      await expectRefused(c, "UPDATE event_log.event SET type = 'x'", [], NO_TABLE_PRIVILEGE);
      await expectRefused(c, 'DELETE FROM event_log.event', [], NO_TABLE_PRIVILEGE);
    });
  });

  it('can SET ROLE policy_owner but no other owner role, and cannot CREATE ROLE', async () => {
    const owners = await admin.query<{ rolname: string }>(
      "SELECT rolname FROM pg_roles WHERE rolname LIKE '%\\_owner' AND rolname <> 'policy_owner' ORDER BY 1",
    );
    expect(owners.rows.map((r) => r.rolname)).toContain('event_log_owner');
    await asGuard(async (c) => {
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query('RESET ROLE');
      for (const { rolname } of owners.rows) {
        const denied = new RegExp(`permission denied to set role "${rolname}"`);
        await expectRefused(c, `SET LOCAL ROLE ${rolname}`, [], denied);
      }
      await expectRefused(c, 'CREATE ROLE pg_guard_probe', [], /permission denied to create role/);
    });
  });

  it('is a member of policy_owner only, with no elevated attributes', async () => {
    const members = await admin.query<{ rolname: string }>(
      `SELECT r.rolname FROM pg_auth_members m
         JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles l ON l.oid = m.member
        WHERE l.rolname = $1 ORDER BY 1`,
      [LOGIN],
    );
    expect(members.rows.map((r) => r.rolname)).toEqual(['policy_owner']);
    const attrs = await admin.query(
      `SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin
         FROM pg_roles WHERE rolname = $1`,
      [LOGIN],
    );
    expect(attrs.rows).toEqual([
      {
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
        rolcanlogin: true,
      },
    ]);
  });

  it("inserts each of the Guard's event types as policy-guard/system", async () => {
    expect(GUARD_TYPES).toHaveLength(15);
    await asGuard(async (c) => {
      for (const type of GUARD_TYPES) {
        const res = await c.query(INSERT_SQL, [randomUlid(), A, type, GUARD_SOURCE, GUARD_TRUST]);
        expect(res.rowCount).toBe(1);
      }
    });
  });

  it('refuses another source, another trust, or a type outside the Guard list', async () => {
    const allowed = GUARD_TYPES[0];
    await asGuard(async (c) => {
      const row = (type: unknown, source: string, trust: string): unknown[] => [
        randomUlid(),
        A,
        type,
        source,
        trust,
      ];
      await expectRefused(c, INSERT_SQL, row(allowed, 'runtime', GUARD_TRUST), RLS_DENIED);
      await expectRefused(c, INSERT_SQL, row(allowed, GUARD_SOURCE, 'user'), RLS_DENIED);
      await expectRefused(c, INSERT_SQL, row(allowed, GUARD_SOURCE, 'untrusted'), RLS_DENIED);
      await expectRefused(
        c,
        INSERT_SQL,
        row('task.created', GUARD_SOURCE, GUARD_TRUST),
        RLS_DENIED,
      );
      await c.query(INSERT_SQL, row(allowed, GUARD_SOURCE, GUARD_TRUST));
    });
  });
});
