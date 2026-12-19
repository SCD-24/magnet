import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  asTenant,
  B,
  dbUrl,
  expectDenied,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';
import { insertSecretRequest, updateSecretRouting } from './secrets.js';

const MIGRATION = '0348_user_secret_allow_unattended_audit.sql';
const TYPE = 'policy.secret_allow_unattended_changed';
const REQUEST = { name: 'github', host: 'api.example.com', scheme: 'bearer' } as const;
const FN = 'runtime.user_secret_unattended_audit()';
const READ_EVENTS = `SELECT id, type, payload, user_id, source, trust FROM event_log.event
  WHERE type = $1 ORDER BY id`;

interface AuditRow {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  user_id: string;
  source: string;
  trust: string;
}

describe.skipIf(!dbUrl)('allow_unattended audit event, migration 0348 (integration)', () => {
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

  /** The audit events of `user`, read as the migrator in that tenant's context. */
  async function auditEvents(user: string): Promise<AuditRow[]> {
    await c.query('RESET ROLE');
    await asTenant(c, user);
    return (await c.query<AuditRow>(READ_EVENTS, [TYPE])).rows;
  }

  it('appends one event when the owner turns it on and one when they turn it off', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      const id = { userId: A, secretId: row.id };
      await updateSecretRouting(c, { ...id, allowUnattended: true });
      const afterOn = await auditEvents(A);
      expect(afterOn).toHaveLength(1);
      expect(afterOn[0]).toMatchObject({
        type: TYPE,
        user_id: A,
        source: 'operational-store',
        trust: 'system',
        payload: {
          name: REQUEST.name,
          host: REQUEST.host,
          from: false,
          to: true,
          changed_by: A,
        },
      });
      await c.query('SET LOCAL ROLE platform_api_secrets');
      await updateSecretRouting(c, { ...id, allowUnattended: false });
      const afterOff = await auditEvents(A);
      expect(afterOff).toHaveLength(2);
      expect(afterOff[1]?.payload).toMatchObject({ from: true, to: false });
    });
  });

  it('writes nothing for a repeat of the stored value or for another column', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      const id = { userId: A, secretId: row.id };
      await updateSecretRouting(c, { ...id, allowUnattended: false }); // already false
      await updateSecretRouting(c, { ...id, pathPrefixes: ['/repos'] });
      await updateSecretRouting(c, { ...id, allowUnattended: true });
      await c.query('SET LOCAL ROLE platform_api_secrets');
      await updateSecretRouting(c, { ...id, allowUnattended: true }); // repeat of true
      await updateSecretRouting(c, { ...id, askEachTime: false });
      expect(await auditEvents(A)).toHaveLength(1);
    });
  });

  it('audits a row created with the switch already on, and not one created with it off', async () => {
    await asRole('platform_api_secrets', A, async () => {
      await insertSecretRequest(c, { userId: A, ...REQUEST });
      expect(await auditEvents(A)).toHaveLength(0);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      await c.query(
        `INSERT INTO runtime.user_secret (user_id, name, host, scheme, allow_unattended)
         VALUES ($1, 'direct', 'direct.example.com', 'bearer', true)`,
        [A],
      );
      const events = await auditEvents(A);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({ name: 'direct', from: false, to: true });
    });
  });

  it('records no secret value, token or header, only the five keys', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, {
        ...{ userId: A, ...REQUEST },
        ...{ header: 'X-Api-Key', username: 'robot', reason: 'private reason' },
      });
      await updateSecretRouting(c, { userId: A, secretId: row.id, allowUnattended: true });
      const [event] = await auditEvents(A);
      expect(Object.keys(event?.payload ?? {}).sort()).toEqual(
        ['changed_by', 'from', 'host', 'name', 'to'].sort(),
      );
    });
  });

  it('keeps the event in the changing transaction: a rolled-back flip leaves none', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      const rowId = (await insertSecretRequest(c, { userId: A, ...REQUEST })).id;
      await c.query('SAVEPOINT flip');
      await updateSecretRouting(c, { userId: A, secretId: rowId, allowUnattended: true });
      expect(await auditEvents(A)).toHaveLength(1);
      await c.query('ROLLBACK TO flip');
      expect(await auditEvents(A)).toHaveLength(0);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('gives platform_api_secrets no way to write or read the event log', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      await updateSecretRouting(c, { userId: A, secretId: row.id, allowUnattended: true });
      const insert = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
        VALUES ($1, $2, $3, now(), 'operational-store', 'system')`;
      await expectDenied(c, insert, [randomUlid(), A, TYPE], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, READ_EVENTS, [TYPE], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, 'SELECT count(*) FROM event_log.event', [], PG_INSUFFICIENT_PRIVILEGE);
    });
    const grants = await c.query<{ n: string }>(
      `SELECT count(*) AS n FROM information_schema.role_table_grants
        WHERE table_schema = 'event_log' AND table_name = 'event'
          AND grantee = 'platform_api_secrets'`,
    );
    expect(grants.rows[0]?.n).toBe('0');
  });

  it('is a definer function of runtime_owner with a fixed search_path and no PUBLIC EXECUTE', async () => {
    const fn = await c.query<{
      owner: string;
      definer: boolean;
      config: string[] | null;
      acl: string[] | null;
    }>(
      `SELECT p.proowner::regrole::text AS owner, p.prosecdef AS definer, p.proconfig AS config,
              p.proacl::text[] AS acl
         FROM pg_proc p WHERE p.oid = $1::regprocedure`,
      [FN],
    );
    expect(fn.rows[0]).toMatchObject({ owner: 'runtime_owner', definer: true });
    expect(fn.rows[0]?.config).toEqual(['search_path=pg_catalog, runtime']);
    expect(fn.rows[0]?.acl).toEqual(['runtime_owner=X/runtime_owner']);
    for (const role of ['platform_api_secrets', 'agent_worker_secrets', 'runtime_service']) {
      const has = await c.query<{ ok: boolean }>(
        'SELECT has_function_privilege($1, $2::regprocedure, $3) AS ok',
        [role, FN, 'EXECUTE'],
      );
      expect(has.rows[0]?.ok, role).toBe(false);
    }
  });

  it('holds runtime_owner to the three types it may append, this one among them', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE runtime_owner');
      const insert = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
        VALUES ($1, $2, $3, now(), $4, 'system')`;
      await expectDenied(
        c,
        insert,
        [randomUlid(), A, 'policy.decision', 'operational-store'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(c, insert, [randomUlid(), A, TYPE, 'agent-runtime'], '42501');
      await c.query(insert, [randomUlid(), A, TYPE, 'operational-store']);
      await c.query(insert, [randomUlid(), A, 'work_item.transitioned', 'agent-runtime']);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('does not let another tenant flip or see the secret, and the event carries its own user', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      const mine = await insertSecretRequest(c, { userId: A, ...REQUEST });
      // Tenant B names A's secret id: row-level security finds no row, so nothing changes.
      await asTenant(c, B);
      const stolen = await updateSecretRouting(c, {
        ...{ userId: B, secretId: mine.id },
        allowUnattended: true,
      });
      expect(stolen).toBeNull();
      await c.query('SAVEPOINT other_tenant');
      const direct = await c.query(
        'UPDATE runtime.user_secret SET allow_unattended = true WHERE id = $1',
        [mine.id],
      );
      expect(direct.rowCount).toBe(0);
      await c.query('ROLLBACK TO other_tenant');
      expect(await auditEvents(A)).toHaveLength(0);
      expect(await auditEvents(B)).toHaveLength(0);
      // B's own flip is B's event; A cannot read it.
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      const theirs = await insertSecretRequest(c, { userId: B, ...REQUEST });
      await updateSecretRouting(c, { userId: B, secretId: theirs.id, allowUnattended: true });
      const forB = await auditEvents(B);
      expect(forB).toHaveLength(1);
      expect(forB[0]).toMatchObject({ user_id: B, payload: { changed_by: B } });
      expect(await auditEvents(A)).toHaveLength(0);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('hides the event from the scheduler and the runtime subscriber reads', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      await updateSecretRouting(c, { userId: A, secretId: row.id, allowUnattended: true });
      expect(await auditEvents(A)).toHaveLength(1);
      await asTenant(c, NO_TENANT);
      for (const role of ['scheduler_service', 'runtime_service']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        const seen = await c.query('SELECT id FROM event_log.event WHERE type = $1', [TYPE]);
        expect(seen.rows, role).toEqual([]);
        await c.query('RESET ROLE');
      }
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('is idempotent: applying it again leaves one trigger of each kind and one event per flip', async () => {
    const sql = await readFile(resolve(migrationsDir, MIGRATION), 'utf8');
    await c.query('BEGIN');
    try {
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const triggers = await c.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger
          WHERE tgrelid = 'runtime.user_secret'::regclass AND tgname LIKE 'user_secret_unattended_audit%'
          ORDER BY tgname`,
      );
      expect(triggers.rows.map((r) => r.tgname)).toEqual([
        'user_secret_unattended_audit',
        'user_secret_unattended_audit_insert',
      ]);
      const policies = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_policies WHERE policyname = 'runtime_owner_insert_types'`,
      );
      expect(policies.rows[0]?.n).toBe('1');
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      await updateSecretRouting(c, { userId: A, secretId: row.id, allowUnattended: true });
      expect(await auditEvents(A)).toHaveLength(1);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
