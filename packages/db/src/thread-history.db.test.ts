import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  ULID_LENGTH,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATIONS = ['0231_thread_event_lookup_indexes.sql', '0232_thread_event_lookup.sql'];
const OWNER = 'event_log_thread_lookup';
const READER = 'platform_api_reader';
const OTHER_ROLES = ['runtime_service', 'memory_engine_reader', 'event_log_owner'];
const MAX_IDS = 500;
const OVER_CAP = 10_000;
const THREAD_IDS_SQL = 'SELECT id FROM event_log.thread_event_ids($1, $2, $3)';
const OPEN_TASKS_SQL = 'SELECT id FROM event_log.thread_open_task_ids($1, $2, $3)';
const SEED_SQL = `INSERT INTO event_log.event (id, user_id, task_id, type, payload, occurred_at, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), 'test', 'system')`;
const BULK_SQL = `INSERT INTO event_log.event (id, user_id, type, payload, occurred_at, source, trust)
  SELECT $1::text || lpad(n::text, 5, '0'), $2, 'message.received',
         jsonb_build_object('threadId',
           CASE WHEN n % $5::int = 0 THEN $3::text ELSE 'other-' || (n % $5::int) END),
         now(), 'test', 'system'
    FROM generate_series(1, $4::int) n`;
const bulkPrefix = (tag: string): string => fixture(`${tag}00000`).slice(0, -5);
const CAP_EVENTS = 3000;
const CAP_EVERY = 5;
const INDEX_EVENTS = 20_000;
const INDEX_EVERY = 400;
const PAGE = 10;
const READ_BUDGET = 4 * PAGE;
const PROBE_BUDGET = 50;
const SALT_LENGTH = 8;
const TOP_ID = '7'.padEnd(ULID_LENGTH - SALT_LENGTH, 'Z') + fixture('').slice(-SALT_LENGTH);
const BOTTOM_TASK = '0'.repeat(ULID_LENGTH);
const PLAN_MODES = ['force_custom_plan', 'force_generic_plan'];
const READS_SQL = `SELECT pg_stat_get_xact_numscans('event_log.event'::regclass)::int AS "seqScans",
       (SELECT sum(pg_stat_get_xact_tuples_returned(indexrelid))::int FROM pg_index
         WHERE indrelid = 'event_log.event'::regclass) AS "indexEntries",
       pg_stat_get_xact_tuples_returned('event_log.event_pkey'::regclass)::int AS "pkey",
       pg_stat_get_xact_tuples_returned('event_log.event_user_id_id_idx'::regclass)::int AS "userWalk"`;
const EXECUTE_GRANTS_SQL = `SELECT p.proname AS fn, a.grantee::regrole::text AS grantee
  FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
 WHERE p.pronamespace = 'event_log'::regnamespace
   AND p.proname IN ('thread_event_ids', 'thread_open_task_ids') AND a.privilege_type = 'EXECUTE'
 ORDER BY 1, 2`;
const PROBE_ROLE = `thread_lookup_probe_${fixture('').slice(-SALT_LENGTH).toLowerCase()}`;
const LIVE_MEMBERSHIP_SQL = `SELECT m.rolname FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member
 WHERE a.roleid = $1::regrole AND (a.inherit_option OR a.set_option)`;

let seq = 0;
const nextId = (): string => fixture(`E${String((seq += 1)).padStart(4, '0')}`);

async function add(
  c: pg.Client,
  user: string,
  type: string,
  payload: Record<string, string>,
  task: string | null = null,
): Promise<string> {
  const id = nextId();
  await c.query(SEED_SQL, [id, user, task, type, JSON.stringify(payload)]);
  return id;
}

interface Tenant {
  thread: string;
  room: string;
  threadIds: string[];
  roomIds: string[];
  openTaskCreated: string;
}

async function seedTenant(c: pg.Client, user: string, tag: string): Promise<Tenant> {
  await asTenant(c, user);
  const thread = fixture(`T${tag}`);
  const room = fixture(`R${tag}`);
  const done = fixture(`D${tag}`);
  const open = fixture(`P${tag}`);
  const inThread = { threadId: thread };
  const threadIds = [
    await add(c, user, 'message.received', inThread),
    await add(c, user, 'task.created', inThread, done),
    await add(c, user, 'policy.decision', { outcome: 'block', stage: 'judge' }, done),
    await add(c, user, 'agent.reply', inThread, done),
    await add(c, user, 'task.completed', inThread, done),
    await add(c, user, 'agent.message', { threadId: fixture(`C${tag}`), senderThreadId: thread }),
    await add(c, user, 'task.created', inThread, open),
  ];
  await add(c, user, 'step.model_call', inThread, open);
  await add(c, user, 'message.received', { threadId: fixture(`X${tag}`) });
  const roomIds = [
    await add(c, user, 'room.wake_capped', { roomId: room }),
    await add(c, user, 'room.lead_changed', { room_id: room }),
  ];
  return { thread, room, threadIds, roomIds, openTaskCreated: threadIds[threadIds.length - 1]! };
}

async function readerIds(
  c: pg.Client,
  user: string,
  sql: string,
  params: unknown[],
): Promise<string[]> {
  await asTenant(c, user);
  await c.query(`SET LOCAL ROLE ${READER}`);
  const res = await c.query<{ id: string }>(sql, params);
  await c.query('RESET ROLE');
  return res.rows.map((r) => r.id);
}

interface Reads {
  seqScans: number;
  indexEntries: number;
  pkey: number;
  userWalk: number;
}

async function reads(c: pg.Client): Promise<Reads> {
  return (await c.query<Reads>(READS_SQL)).rows[0]!;
}

describe.skipIf(!dbUrl)('thread history lookup (0231, 0232, integration)', () => {
  it("returns the caller's thread, room and open-task ids newest first, before a cursor", async () => {
    await inTx(async (c) => {
      const a = await seedTenant(c, A, 'A');
      const newestFirst = [...a.threadIds].reverse();
      expect(await readerIds(c, A, THREAD_IDS_SQL, [a.thread, null, MAX_IDS])).toEqual(newestFirst);
      expect(await readerIds(c, A, THREAD_IDS_SQL, [a.room, null, MAX_IDS])).toEqual(
        [...a.roomIds].reverse(),
      );
      expect(await readerIds(c, A, OPEN_TASKS_SQL, [a.thread, null, MAX_IDS])).toEqual([
        a.openTaskCreated,
      ]);
      const cursor = a.threadIds[4]!;
      expect(await readerIds(c, A, THREAD_IDS_SQL, [a.thread, cursor, MAX_IDS])).toEqual(
        a.threadIds.slice(0, 4).reverse(),
      );
      expect(await readerIds(c, A, OPEN_TASKS_SQL, [a.thread, a.openTaskCreated, MAX_IDS])).toEqual(
        [],
      );
      expect(await readerIds(c, A, THREAD_IDS_SQL, [a.thread, null, 2])).toEqual(
        newestFirst.slice(0, 2),
      );
      expect(await readerIds(c, A, THREAD_IDS_SQL, [a.thread, null, null])).toEqual([]);
    });
  });

  it('returns a judge block before the cursor whose task.created is at or after it', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      const thread = fixture('TS');
      const task = fixture('DS');
      const block = await add(c, A, 'policy.decision', { outcome: 'block', stage: 'judge' }, task);
      const created = await add(c, A, 'task.created', { threadId: thread }, task);
      expect(await readerIds(c, A, THREAD_IDS_SQL, [thread, created, MAX_IDS])).toEqual([block]);
      expect(await readerIds(c, A, THREAD_IDS_SQL, [thread, null, MAX_IDS])).toEqual([
        created,
        block,
      ]);
    });
  });

  it("never returns another tenant's ids, in any arm", async () => {
    await inTx(async (c) => {
      const a = await seedTenant(c, A, 'A');
      const b = await seedTenant(c, B, 'B');
      for (const key of [b.thread, b.room]) {
        expect(await readerIds(c, A, THREAD_IDS_SQL, [key, null, MAX_IDS])).toEqual([]);
      }
      expect(await readerIds(c, A, OPEN_TASKS_SQL, [b.thread, null, MAX_IDS])).toEqual([]);
      const own = await readerIds(c, A, THREAD_IDS_SQL, [a.thread, null, MAX_IDS]);
      expect(own.filter((id) => [...b.threadIds, ...b.roomIds].includes(id))).toEqual([]);
    });
  });

  it('returns no ids when app.user_id is empty or was never set', async () => {
    await inTx(async (c) => {
      const a = await seedTenant(c, A, 'A');
      for (const key of [a.thread, a.room]) {
        expect(await readerIds(c, NO_TENANT, THREAD_IDS_SQL, [key, null, MAX_IDS])).toEqual([]);
      }
      expect(await readerIds(c, NO_TENANT, OPEN_TASKS_SQL, [a.thread, null, MAX_IDS])).toEqual([]);
    });
    await inTx(async (c) => {
      const unset = await c.query<{ v: string | null }>(
        "SELECT current_setting('app.user_id', true) AS v",
      );
      expect(unset.rows[0]?.v ?? null).toBeNull();
      await c.query(`SET LOCAL ROLE ${READER}`);
      expect((await c.query(THREAD_IDS_SQL, [fixture('TA'), null, MAX_IDS])).rows).toEqual([]);
      expect((await c.query(OPEN_TASKS_SQL, [fixture('TA'), null, MAX_IDS])).rows).toEqual([]);
    });
  });

  it('caps a page at 500 ids and pages on with the last id as the cursor', async () => {
    await inTx(async (c) => {
      const a = await seedTenant(c, A, 'A');
      await c.query(BULK_SQL, [bulkPrefix('F'), A, a.thread, CAP_EVENTS, CAP_EVERY]);
      await asTenant(c, B);
      await c.query(BULK_SQL, [bulkPrefix('G'), B, a.thread, CAP_EVENTS, CAP_EVERY]);
      const page = await readerIds(c, A, THREAD_IDS_SQL, [a.thread, null, OVER_CAP]);
      expect(page).toHaveLength(MAX_IDS);
      expect(page).toEqual([...page].sort().reverse());
      const rest = await readerIds(c, A, THREAD_IDS_SQL, [a.thread, page.at(-1), OVER_CAP]);
      expect(rest).toHaveLength(CAP_EVENTS / CAP_EVERY + a.threadIds.length - MAX_IDS);
    });
  });

  it('reads one page by index under custom and generic plans, never event_pkey', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      const a = await seedTenant(c, A, 'N');
      await c.query(BULK_SQL, [bulkPrefix('H'), A, a.thread, INDEX_EVENTS, INDEX_EVERY]);
      await asTenant(c, B);
      await c.query(BULK_SQL, [bulkPrefix('J'), B, a.thread, INDEX_EVENTS, 1]);
      await asTenant(c, A);
      await c.query(SEED_SQL, [TOP_ID, A, TOP_ID, 'message.received', '{}']);
      await c.query(SEED_SQL, [fixture('BTM'), A, BOTTOM_TASK, 'message.received', '{}']);
      await c.query('ANALYZE event_log.event');
      for (const mode of PLAN_MODES) {
        await c.query(`SET LOCAL plan_cache_mode = ${mode}`);
        const before = await reads(c);
        expect(await readerIds(c, A, THREAD_IDS_SQL, [a.thread, null, PAGE])).toHaveLength(PAGE);
        await readerIds(c, A, THREAD_IDS_SQL, [a.room, null, PAGE]);
        await readerIds(c, A, OPEN_TASKS_SQL, [a.thread, null, PAGE]);
        const after = await reads(c);
        const pkey = after.pkey - before.pkey;
        const lookup = after.indexEntries - before.indexEntries - pkey;
        expect(after.seqScans - before.seqScans, mode).toBe(0);
        expect(after.userWalk - before.userWalk, mode).toBe(0);
        expect(pkey, mode).toBeLessThan(PROBE_BUDGET);
        expect(lookup, mode).toBeGreaterThan(0);
        expect(lookup, mode).toBeLessThan(READ_BUDGET);
      }
    });
  });

  it('lets only platform_api_reader execute the functions', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      const grants = await c.query<{ fn: string; grantee: string }>(EXECUTE_GRANTS_SQL);
      expect(grants.rows).toEqual(
        ['thread_event_ids', 'thread_open_task_ids'].flatMap((fn) =>
          [OWNER, READER].map((grantee) => ({ fn, grantee })),
        ),
      );
      await c.query(`CREATE ROLE ${PROBE_ROLE} NOLOGIN`);
      await c.query(`GRANT ${PROBE_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await asTenant(c, A);
      for (const sql of [THREAD_IDS_SQL, OPEN_TASKS_SQL]) {
        for (const role of [PROBE_ROLE, ...OTHER_ROLES]) {
          await c.query(`SET LOCAL ROLE ${role}`);
          await expectDenied(c, sql, [fixture('TA'), null, 1], PG_INSUFFICIENT_PRIVILEGE);
          await c.query('RESET ROLE');
        }
      }
    });
  });

  it('leaves no role able to act as the owner or use its policy', async () => {
    await inTx(async (c) => {
      const members = await c.query<{ rolname: string }>(
        `SELECT r.rolname FROM pg_roles r
          WHERE NOT r.rolsuper AND r.rolname <> $1
            AND (pg_has_role(r.oid, $1, 'USAGE') OR pg_has_role(r.oid, $1, 'SET'))`,
        [OWNER],
      );
      expect(members.rows).toEqual([]);
      expect((await c.query(LIVE_MEMBERSHIP_SQL, [OWNER])).rows).toEqual([]);
      await asTenant(c, B);
      await add(c, B, 'task.created', { threadId: fixture('TB') }, fixture('DB'));
      await add(c, B, 'room.wake_capped', { roomId: fixture('RB') });
      await add(c, B, 'policy.decision', { outcome: 'block', stage: 'judge' }, fixture('DB'));
      await asTenant(c, A);
      for (const role of [null, READER, ...OTHER_ROLES]) {
        if (role) await c.query(`SET LOCAL ROLE ${role}`);
        const seen = await c.query('SELECT id FROM event_log.event WHERE user_id = $1', [B]);
        expect(seen.rows, role ?? 'migrator').toEqual([]);
        await expectDenied(c, `SET LOCAL ROLE ${OWNER}`, [], PG_INSUFFICIENT_PRIVILEGE);
        await c.query('RESET ROLE');
      }
    });
  });

  it('gives the owner no login, no inheritance, no writes and only the five columns it reads', async () => {
    await inTx(async (c) => {
      const role = await c.query<{ rolcanlogin: boolean; rolinherit: boolean }>(
        'SELECT rolcanlogin, rolinherit FROM pg_roles WHERE rolname = $1',
        [OWNER],
      );
      expect(role.rows).toEqual([{ rolcanlogin: false, rolinherit: false }]);
      const writes = await c.query(
        `SELECT c.oid::regclass::text AS rel FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
          WHERE a.grantee = $1::regrole AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
         UNION ALL
         SELECT att.attrelid::regclass::text FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a
          WHERE a.grantee = $1::regrole AND a.privilege_type IN ('INSERT', 'UPDATE')`,
        [OWNER],
      );
      expect(writes.rows).toEqual([]);
      const cols = await c.query<{ attname: string }>(
        `SELECT attname FROM pg_attribute
          WHERE attrelid = 'event_log.event'::regclass AND attnum > 0 AND NOT attisdropped
            AND has_column_privilege($1, attrelid, attnum, 'SELECT') ORDER BY attname`,
        [OWNER],
      );
      expect(cols.rows.map((r) => r.attname)).toEqual([
        'id',
        'payload',
        'task_id',
        'type',
        'user_id',
      ]);
    });
  });

  it('re-applies cleanly twice and leaves no membership behind', async () => {
    await inTx(async (c) => {
      for (const name of [...MIGRATIONS, ...MIGRATIONS]) {
        await reapplyMigrationSql(c, readFileSync(resolve(migrationsDir, name), 'utf8'));
      }
      expect((await c.query(LIVE_MEMBERSHIP_SQL, [OWNER])).rows).toEqual([]);
      const a = await seedTenant(c, A, 'A');
      expect(await readerIds(c, A, THREAD_IDS_SQL, [a.thread, null, MAX_IDS])).toEqual(
        [...a.threadIds].reverse(),
      );
    });
  });
});
