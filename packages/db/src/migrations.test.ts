import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate, migrationsDir } from './migrate.js';
import { withUserContext } from './with-user-context.js';
import {
  A,
  B,
  EVENT_SQL,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  TASK_SQL,
  TURN_SQL,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const all = files.map((f) => readFileSync(resolve(migrationsDir, f), 'utf8')).join('\n');
const tables = [...all.matchAll(/CREATE TABLE IF NOT EXISTS ([\w."]+)/g)].map((m) => m[1] ?? '');
/** Tables that hold no tenant data and intentionally have no RLS. */
// channel_link_code rows exist before any user is known (unlinked sender); only
// registry_service can reach it, and codes are stored hashed (0017).
const NO_RLS_TABLES = ['runtime.subscription_cursor', 'registry.channel_link_code'];
const tenantTables = tables.filter((t) => !NO_RLS_TABLES.includes(t));
const esc = (t: string): string => t.replace('.', '\\.');

describe('migration SQL (static)', () => {
  it('finds tables', () => {
    expect(tables.length).toBeGreaterThanOrEqual(19);
  });

  it.each(tenantTables)('%s has RLS, policy, owner and tenant column', (table) => {
    expect(all).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    expect(all).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
    expect(all).toMatch(new RegExp(`ALTER TABLE ${esc(table)} OWNER TO \\w+_owner;`));
    expect(all).toMatch(new RegExp(`CREATE POLICY \\w+ ON ${esc(table)}\\s+USING`));
    expect(all).toMatch(new RegExp(`ON ${esc(table)}\\s+USING \\(.*(user_id|owner_id|id) `, 's'));
  });

  it('makes the event log append-only', () => {
    expect(all).toContain('BEFORE UPDATE OR DELETE ON event_log.event');
    expect(all).toContain('REVOKE UPDATE, DELETE, TRUNCATE ON event_log.event FROM PUBLIC');
  });

  it('has no passwords or login roles', () => {
    expect(all).not.toMatch(/PASSWORD/i);
    expect(all.replace(/NOLOGIN/g, '')).not.toMatch(/LOGIN/i);
  });

  it('defines interaction_turn and all schemas', () => {
    expect(tables).toContain('history.interaction_turn');
    const schemas = ['registry', 'tools', 'policy', 'runtime', 'scheduling'];
    for (const s of [...schemas, 'event_log', 'history', 'memory']) {
      expect(all).toContain(`CREATE SCHEMA IF NOT EXISTS ${s};`);
    }
  });
});

async function probeIsolation(client: pg.Client): Promise<number | null> {
  const a = fixture('A');
  const b = fixture('B');
  await client.query('BEGIN');
  await client.query("SELECT set_config('app.user_id', $1, true)", [b]);
  await client.query('SET LOCAL ROLE history_owner');
  await client.query(
    "INSERT INTO history.interaction_turn (id, user_id, thread_id, role, content) VALUES ($1, $1, $1, 'user', 'x')",
    [b],
  );
  await client.query('RESET ROLE');
  await client.query("SELECT set_config('app.user_id', $1, true)", [a]);
  await client.query('SET LOCAL ROLE rls_probe');
  const res = await client.query('SELECT 1 FROM history.interaction_turn');
  await client.query('ROLLBACK');
  return res.rowCount;
}

describe.skipIf(!process.env['DATABASE_URL'])('migrations (integration)', () => {
  it('is idempotent and enforces tenant isolation', async () => {
    const url = process.env['DATABASE_URL'] ?? '';
    await migrate(url);
    expect(await migrate(url)).toEqual([]);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rls_probe') THEN CREATE ROLE rls_probe NOLOGIN; END IF; END $$",
      );
      await client.query('GRANT USAGE ON SCHEMA history TO rls_probe');
      await client.query('GRANT SELECT ON history.interaction_turn TO rls_probe');
      expect(await probeIsolation(client)).toBe(0);
    } finally {
      await client.end();
    }
  });

  // There are no down migrations, so re-applying being a no-op is the supported check.
  it('records every migration file once, in order, and re-applying is a no-op', async () => {
    const url = process.env['DATABASE_URL'] ?? '';
    await migrate(url);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const res = await client.query<{ filename: string }>(
        'SELECT filename FROM public.schema_migrations ORDER BY filename',
      );
      expect(res.rows.map((r) => r.filename)).toEqual(files);
    } finally {
      await client.end();
    }
    expect(await migrate(url)).toEqual([]);
  });
});

describe.skipIf(!dbUrl)('service roles, message path and identity link (integration)', () => {
  it('restricts event types per writer role', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      await c.query(EVENT_SQL, [fixture('1'), A, 'agent.reply', 'untrusted']);
      await expectDenied(
        c,
        EVENT_SQL,
        [fixture('2'), A, 'message.received', 'untrusted'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        EVENT_SQL,
        [fixture('7'), A, 'agent.reply', 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_service');
      await c.query(EVENT_SQL, [fixture('3'), A, 'task.created', null]);
      await expectDenied(
        c,
        EVENT_SQL,
        [fixture('4'), A, 'agent.reply', null],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        EVENT_SQL,
        [fixture('8'), A, 'task.created', 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE event_ingestion_writer');
      await c.query(EVENT_SQL, [fixture('5'), A, 'message.received', 'user']);
    });
  });

  it('lets runtime_service read across tenants but not platform_api_reader', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(EVENT_SQL, [fixture('6'), A, 'message.received', 'user']);
      await asTenant(c, B);
      const read = 'SELECT id FROM event_log.event WHERE id = $1';
      await c.query('SET LOCAL ROLE runtime_service');
      expect((await c.query(read, [fixture('6')])).rowCount).toBe(1);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_reader');
      expect((await c.query(read, [fixture('6')])).rowCount).toBe(0);
    });
  });

  it('emits NOTIFY carrying only id and user_id', async () => {
    const pool = new pg.Pool({ connectionString: dbUrl });
    await migrate(dbUrl);
    const listener = new pg.Client({ connectionString: dbUrl });
    await listener.connect();
    const eventId = randomUlid();
    const userId = randomUlid();
    try {
      await listener.query('LISTEN event_log');
      const got = new Promise<unknown>((resolve) => {
        listener.on('notification', (m) => {
          const body = JSON.parse(m.payload ?? '{}') as { id?: string };
          if (body.id === eventId) resolve(body);
        });
      });
      await withUserContext(pool, userId, (c) =>
        c.query(EVENT_SQL, [eventId, userId, 'notify.test', null]),
      );
      expect(await got).toEqual({ id: eventId, user_id: userId });
    } finally {
      await listener.end();
      await pool.end();
    }
  });

  it('dedupes tasks by (source_event_id, owner_agent_id) and holds the cursor', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE runtime_service');
      await c.query(TASK_SQL, [fixture('7'), A, fixture('8')]);
      await expectDenied(c, TASK_SQL, [fixture('9'), A, fixture('8')], PG_UNIQUE_VIOLATION);
      await c.query(TASK_SQL, [fixture('9'), A, fixture('A')]);
      const cursor = `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
        VALUES ('t', $1, now())`;
      await c.query(cursor, [fixture('8')]);
      await c.query("UPDATE runtime.subscription_cursor SET last_event_id = $1 WHERE name = 't'", [
        fixture('A'),
      ]);
    });
  });

  it('makes interaction turns idempotent per (task_id, role)', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      await c.query(TURN_SQL, [fixture('7'), A, 'user', fixture('8')]);
      await c.query(TURN_SQL, [fixture('8'), A, 'agent', fixture('8')]);
      await expectDenied(c, TURN_SQL, [fixture('9'), A, 'user', fixture('8')], PG_UNIQUE_VIOLATION);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE memory_engine_reader');
      expect((await c.query('SELECT 1 FROM history.interaction_turn')).rowCount).toBe(2);
      await expectDenied(
        c,
        TURN_SQL,
        [fixture('B'), A, 'user', fixture('C')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('ensure_user is idempotent, suffixes collisions; resolve_user returns null if unknown', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      const ensure = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4)';
      const first = await c.query(ensure, [fixture('1'), 'iss', 'sub-1', 'alice']);
      const again = await c.query(ensure, [fixture('2'), 'iss', 'sub-1', 'alice']);
      const other = await c.query(ensure, [fixture('3'), 'iss', 'sub-2', 'alice']);
      expect(first.rows[0]).toMatchObject({ id: fixture('1'), username: 'alice', created: true });
      expect(again.rows[0]).toMatchObject({ id: fixture('1'), username: 'alice', created: false });
      expect(other.rows[0]).toMatchObject({ id: fixture('3'), username: 'alice1', created: true });
      const resolve = 'SELECT registry.resolve_user($1, $2) AS id';
      expect((await c.query(resolve, ['iss', 'sub-1'])).rows[0]).toEqual({ id: fixture('1') });
      expect((await c.query(resolve, ['iss', 'nobody'])).rows[0]).toEqual({ id: null });
    });
  });

  it('lets platform_api_reader read only its own approvals, read-only (0015)', async () => {
    const url = dbUrl;
    await migrate(url);
    expect(await migrate(url)).toEqual([]);
    const insert = `INSERT INTO policy.approval (id, user_id, status, action_hash, risk_class)
      VALUES ($1, $2, 'pending', '\\x00', 'low')`;
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(insert, [fixture('1'), A]);
      await asTenant(c, B);
      await c.query(insert, [fixture('2'), B]);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      const res = await c.query<{ id: string }>(
        'SELECT id, status, decided_at FROM policy.approval',
      );
      expect(res.rows.map((r) => r.id)).toEqual([fixture('1')]);
      await expectDenied(
        c,
        "UPDATE policy.approval SET status = 'approved' WHERE id = $1",
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('grants registry_service the AgentAdmin tables from 0011_registry_lifecycle', async () => {
    // has_table_privilege is true if ANY listed privilege is held, so check one at a time.
    const needed: [string, string[]][] = [
      ['registry.handle', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
      ['registry.deployment', ['SELECT', 'INSERT']],
      ['registry.definition_eval', ['SELECT', 'INSERT', 'UPDATE']],
      ['registry.agent_request', ['SELECT', 'INSERT', 'UPDATE']],
    ];
    await inTx(async (c) => {
      for (const [table, privileges] of needed) {
        for (const privilege of privileges) {
          const res = await c.query<{ ok: boolean }>(
            "SELECT has_table_privilege('registry_service', $1, $2) AS ok",
            [table, privilege],
          );
          expect({ table, privilege, ok: res.rows[0]?.ok }).toEqual({ table, privilege, ok: true });
        }
      }
    });
  });
});

const ARCHIVE_FILE = '0050_agent_archive.sql';
const PG_CHECK_VIOLATION = '23514';

describe('0050_agent_archive (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, ARCHIVE_FILE), 'utf8');

  it('adds archived_at and the status check additively and idempotently, without RLS changes', () => {
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS archived_at timestamptz');
    expect(sql).toContain("CHECK (status IS NULL OR status IN ('active', 'paused', 'archived'))");
    expect(sql).toContain('IF NOT EXISTS');
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(sql).not.toMatch(/POLICY|ROW LEVEL SECURITY/i);
  });
});

describe.skipIf(!dbUrl)('registry.agent archive columns (0050, integration)', () => {
  const user = fixture('AR1');
  const agent = fixture('AR2');

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, ARCHIVE_FILE), 'utf8');
      await c.query(sql);
      await c.query(sql);
    });
  });

  it('accepts active, paused, archived and NULL status and rejects anything else', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `ar-${user}`,
      ]);
      await c.query("INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')", [
        agent,
        user,
      ]);
      await c.query(
        "UPDATE registry.agent SET status = 'archived', archived_at = now() WHERE id = $1",
        [agent],
      );
      const row = await c.query<{ status: string; archived: boolean }>(
        'SELECT status, archived_at IS NOT NULL AS archived FROM registry.agent WHERE id = $1',
        [agent],
      );
      expect(row.rows[0]).toEqual({ status: 'archived', archived: true });
      await c.query("UPDATE registry.agent SET status = 'paused' WHERE id = $1", [agent]);
      await c.query('UPDATE registry.agent SET status = NULL WHERE id = $1', [agent]);
      await expectDenied(
        c,
        "UPDATE registry.agent SET status = 'deleted' WHERE id = $1",
        [agent],
        PG_CHECK_VIOLATION,
      );
    });
  });
});
