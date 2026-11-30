import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const STATE_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title)
  VALUES ($1, $2, $3, 'x')`;
const COUNT_SQL = 'SELECT count(*)::int AS n FROM runtime.thread_state WHERE thread_id = $1';

const threadA = fixture('TA');
const threadB = fixture('TB');
const agentA = fixture('GA');
const agentB = fixture('GB');

/** Each reader's whole privilege on the table: SELECT of these columns, sorted (0273). */
const READERS: [string, string[]][] = [
  [
    'memory_engine_reader',
    ['agent_id', 'parent_cutoff_at', 'parent_thread_id', 'summary', 'summary_until', 'thread_id'],
  ],
  ['event_ingestion_writer', ['archived_at', 'thread_id', 'user_id']],
];
const PRIVILEGE_SQL = `SELECT a.attname || ':' || p.priv AS col
  FROM pg_attribute a CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE']) AS p (priv)
  WHERE a.attrelid = 'runtime.thread_state'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND has_column_privilege($1, a.attrelid, a.attnum, p.priv)
  ORDER BY 1`;

/** A row naming only the columns every writer may insert. */
const BARE_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id)
  VALUES ($1, $2, $3)`;
/** Each writer's whole INSERT privilege on the table, sorted (0273). */
const WRITERS: [string, string[]][] = [
  [
    'platform_api_threads',
    [
      'agent_id',
      'archived_at',
      'goal',
      'parent_cutoff_at',
      'parent_thread_id',
      'thread_id',
      'title',
      'user_id',
    ],
  ],
  ['runtime_service', ['agent_id', 'summary', 'summary_until', 'thread_id', 'user_id']],
];

/** Users A and B with one agent each, and one thread_state row each (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  for (const [user, agent, thread] of [
    [A, agentA, threadA],
    [B, agentB, threadB],
  ] as const) {
    await asTenant(c, user);
    await c.query(USER_SQL, [user, `ts-${user}`]);
    await c.query(AGENT_SQL, [agent, user]);
    await c.query(STATE_SQL, [thread, user, agent]);
  }
}

async function count(c: pg.Client, thread: string): Promise<number> {
  return (await c.query<{ n: number }>(COUNT_SQL, [thread])).rows[0]?.n ?? -1;
}

describe.skipIf(!dbUrl)('runtime.thread_state (0273, integration)', () => {
  it.each(['platform_api_threads', 'runtime_service'])(
    'keeps each user to their own rows as %s',
    async (role) => {
      await inTx(async (c) => {
        await seed(c);
        await asTenant(c, A);
        await c.query(`SET LOCAL ROLE ${role}`);
        expect(await count(c, threadA)).toBe(1);
        expect(await count(c, threadB)).toBe(0);
        const upd = await c.query(
          'UPDATE runtime.thread_state SET version = version + 1 WHERE thread_id = $1',
          [threadB],
        );
        expect(upd.rowCount).toBe(0);
        const other = [fixture('T1'), B, null];
        await expectDenied(c, BARE_SQL, other, PG_INSUFFICIENT_PRIVILEGE);
        await c.query(BARE_SQL, [fixture('T4'), A, null]);
      });
    },
  );

  it.each(WRITERS)('lets %s insert only its own columns', async (role, columns) => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      const held = await c.query<{ col: string }>(PRIVILEGE_SQL, [role]);
      const inserts = held.rows.map((r) => r.col).filter((col) => col.endsWith(':INSERT'));
      expect(inserts).toEqual(columns.map((name) => `${name}:INSERT`));
      await c.query(`SET LOCAL ROLE ${role}`);
      const foreign = role === 'runtime_service' ? 'title' : 'summary';
      const sql = `INSERT INTO runtime.thread_state (thread_id, user_id, ${foreign})
        VALUES ($1, $2, 'x')`;
      await expectDenied(c, sql, [fixture('T5'), A], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it("refuses a row naming another user's agent, and admits a room thread (no agent)", async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_threads');
      const foreign = [fixture('T2'), A, agentB];
      await expectDenied(c, STATE_SQL, foreign, PG_INSUFFICIENT_PRIVILEGE);
      await c.query(STATE_SQL, [fixture('T3'), A, null]);
      expect(await count(c, fixture('T3'))).toBe(1);
    });
  });

  it.each(READERS)(
    'lets %s read its columns of its own rows, never title or goal',
    async (role, columns) => {
      await inTx(async (c) => {
        await seed(c);
        await asTenant(c, A);
        const held = await c.query<{ col: string }>(PRIVILEGE_SQL, [role]);
        expect(held.rows.map((r) => r.col)).toEqual(columns.map((name) => `${name}:SELECT`));
        await c.query(`SET LOCAL ROLE ${role}`);
        const read = await c.query(`SELECT ${columns.join()} FROM runtime.thread_state
          WHERE thread_id IN ('${threadA}', '${threadB}')`);
        expect(read.rows).toMatchObject([{ thread_id: threadA }]);
        for (const name of ['title', 'goal']) {
          const sql = `SELECT ${name} FROM runtime.thread_state`;
          await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
        }
        await expectDenied(c, 'DELETE FROM runtime.thread_state', [], PG_INSUFFICIENT_PRIVILEGE);
      });
    },
  );

  it("keys a row by user and thread, so another user's row for the id blocks nobody (0283)", async () => {
    await inTx(async (c) => {
      await seed(c);
      // User B holds a row for threadA's id (a squatter); user A still creates and owns theirs.
      await asTenant(c, B);
      await c.query(STATE_SQL, [threadA, B, agentB]);
      await asTenant(c, A);
      const insert = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title)
        VALUES ($1, $2, $3, 'mine') ON CONFLICT (user_id, thread_id) DO NOTHING RETURNING title`;
      await c.query(`DELETE FROM runtime.thread_state WHERE thread_id = $1`, [threadA]);
      const mine = await c.query<{ title: string }>(insert, [threadA, A, agentA]);
      expect(mine.rows).toEqual([{ title: 'mine' }]);
      // B's row for the same id survived A's delete and insert (A's delete only saw A's rows).
      await asTenant(c, B);
      expect(await count(c, threadA)).toBe(1);
      await asTenant(c, A);
      // The same user and thread still conflict.
      const again = await c.query(insert, [threadA, A, agentA]);
      expect(again.rowCount).toBe(0);
    });
  });

  it('lets each writer update only its own columns', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      const set = (col: string): string =>
        `UPDATE runtime.thread_state SET ${col} = NULL WHERE thread_id = $1`;
      await c.query('SET LOCAL ROLE platform_api_threads');
      await c.query(set('goal'), [threadA]);
      await expectDenied(c, set('summary'), [threadA], PG_INSUFFICIENT_PRIVILEGE);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_service');
      await c.query(set('summary'), [threadA]);
      await expectDenied(c, set('title'), [threadA], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, 'DELETE FROM runtime.thread_state', [], PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
