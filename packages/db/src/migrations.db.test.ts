import { EVENT_TYPES } from '@magnet/runtime-contracts';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { files } from './migrations.fixtures.js';
import { withUserContext } from './with-user-context.js';
import {
  A,
  B,
  EVENT_SQL,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  TASK_SQL,
  TURN_SQL,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  lockMigrationDdl,
  randomUlid,
} from './__fixtures__/db.js';

/** A type no platform service emits, as a user event trigger may match. */
const EXT_TYPE = 'ext.ping';
/** A policy.* type, which no cross-tenant subscriber policy admits. */
const POLICY_TYPE = 'policy.decision';
/** An event as agent_worker_writer appends it: its policy pins the source (0239). */
const WORKER_EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), 'agent-worker', COALESCE($4, 'system'))`;
/** The one event shape event_ingestion_writer may append (0112). */
const INGEST_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, 'message.received', now(), 'web-app', 'user')`;

/** Seeds one tenant-A event per type, then returns, sorted, the types `role` reads with no tenant context. */
async function bareReads(c: pg.Client, role: string, types: readonly string[]): Promise<string[]> {
  const ids = types.map(() => randomUlid());
  await asTenant(c, A);
  for (const [i, type] of types.entries()) {
    await c.query(EVENT_SQL, [ids[i], A, type, null]);
  }
  await asTenant(c, NO_TENANT);
  await c.query(`SET LOCAL ROLE ${role}`);
  const res = await c.query<{ type: string }>(
    'SELECT type FROM event_log.event WHERE id = ANY($1)',
    [ids],
  );
  await c.query('RESET ROLE');
  return res.rows.map((r) => r.type).sort((x, y) => x.localeCompare(y));
}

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

/** Creates the rls_probe role and grants it read on history.interaction_turn, under the migration lock. */
async function grantProbe(client: pg.Client): Promise<void> {
  await client.query('BEGIN');
  try {
    await lockMigrationDdl(client);
    await client.query(
      "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rls_probe') THEN CREATE ROLE rls_probe NOLOGIN; END IF; END $$",
    );
    await client.query('GRANT USAGE ON SCHEMA history TO rls_probe');
    await client.query('GRANT SELECT ON history.interaction_turn TO rls_probe');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

describe.skipIf(!process.env['DATABASE_URL'])('migrations (integration)', () => {
  it('is idempotent and enforces tenant isolation', async () => {
    const url = process.env['DATABASE_URL'] ?? '';
    await migrate(url);
    expect(await migrate(url)).toEqual([]);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await grantProbe(client);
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
      await c.query(WORKER_EVENT_SQL, [fixture('1'), A, 'agent.reply', 'untrusted']);
      await expectDenied(
        c,
        WORKER_EVENT_SQL,
        [fixture('2'), A, 'message.received', 'untrusted'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        WORKER_EVENT_SQL,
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
      await c.query(INGEST_SQL, [fixture('5'), A]);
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

  it('denies runtime_service bare reads of task.created and agent.message.dropped (0110)', async () => {
    await inTx(async (c) => {
      const types = [
        EVENT_TYPES.messageReceived,
        EVENT_TYPES.taskCreated,
        EVENT_TYPES.agentMessageDropped,
      ];
      expect(await bareReads(c, 'runtime_service', types)).toEqual([EVENT_TYPES.messageReceived]);
    });
  });

  it('lets scheduler_service read trigger.fired and ext.ping bare, not task.created or policy.* (0110)', async () => {
    await inTx(async (c) => {
      const types = [EVENT_TYPES.triggerFired, EXT_TYPE, EVENT_TYPES.taskCreated, POLICY_TYPE];
      expect(await bareReads(c, 'scheduler_service', types)).toEqual([
        EXT_TYPE,
        EVENT_TYPES.triggerFired,
      ]);
    });
  });

  it('emits NOTIFY carrying only id, user_id and type (0145)', async () => {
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
      expect(await got).toEqual({ id: eventId, user_id: userId, type: 'notify.test' });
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

  it('grants tool_registry_service the tools tables the registry uses, with no DELETE (0053)', async () => {
    const needed: [string, string[], string[]][] = [
      ['tools.tool', ['SELECT', 'INSERT', 'UPDATE'], ['DELETE']],
      ['tools.tool_version', ['SELECT', 'INSERT', 'UPDATE'], ['DELETE']],
      ['tools.mcp_server', ['SELECT', 'INSERT', 'UPDATE'], ['DELETE']],
      ['tools.oauth_connection', ['SELECT', 'INSERT', 'UPDATE'], ['DELETE']],
    ];
    await inTx(async (c) => {
      const check = async (table: string, privilege: string): Promise<boolean | undefined> => {
        const res = await c.query<{ ok: boolean }>(
          "SELECT has_table_privilege('tool_registry_service', $1, $2) AS ok",
          [table, privilege],
        );
        return res.rows[0]?.ok;
      };
      for (const [table, granted, denied] of needed) {
        for (const privilege of granted) {
          expect({ table, privilege, ok: await check(table, privilege) }).toEqual({
            table,
            privilege,
            ok: true,
          });
        }
        for (const privilege of denied) {
          expect({ table, privilege, ok: await check(table, privilege) }).toEqual({
            table,
            privilege,
            ok: false,
          });
        }
      }
    });
  });
});
