import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { monotonicFactory } from 'ulid';
import { createWorkItemPurgeTimer, purgeDoneWorkItems } from './work-item-purge.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ulid = monotonicFactory();
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

describe.skipIf(!DATABASE_URL)('purge of done work items against postgres (0285)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  // The service role the runtime connects as: it may call the two functions and nothing else.
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userA, userB, userC] = [ulid(), ulid(), ulid()];
  const agent = ulid();
  const ids = {
    oldDoneA: ulid(),
    youngDoneA: ulid(),
    openA: ulid(),
    oldDoneB: ulid(),
    oldDoneC: ulid(),
  };

  async function addItem(
    user: string,
    id: string,
    state: 'open' | 'done',
    doneDaysAgo?: number,
  ): Promise<void> {
    await withUserContext(admin, user, (c) =>
      c.query(
        `INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, done_at)
         VALUES ($1, $2, 'an item', $3, $4,
                 CASE WHEN $3 = 'done' THEN now() - make_interval(days => $5) END)`,
        [id, user, state, agent, doneDaysAgo ?? 0],
      ),
    );
  }

  async function itemIds(user: string): Promise<string[]> {
    return withUserContext(admin, user, async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM runtime.work_item WHERE user_id = $1 ORDER BY id',
          [user],
        )
      ).rows.map((r) => r.id),
    );
  }

  beforeAll(async () => {
    for (const [i, user] of [userA, userB, userC].entries()) {
      await withUserContext(admin, user, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          user,
          `purge-${i}-${user}`,
        ]),
      );
    }
    await addItem(userA, ids.oldDoneA, 'done', 31);
    await addItem(userA, ids.youngDoneA, 'done', 29);
    await addItem(userA, ids.openA, 'open');
    await addItem(userB, ids.oldDoneB, 'done', 400);
    await addItem(userC, ids.oldDoneC, 'done', 31);
    // A fact and an access row on an old item go with it (cascade).
    await withUserContext(admin, userA, async (c) => {
      await c.query(
        `INSERT INTO runtime.work_item_access (item_id, user_id, agent_id, via)
         VALUES ($1, $2, $3, 'handoff')`,
        [ids.oldDoneA, userA, ulid()],
      );
      await c.query(
        `INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source)
         VALUES ($1, $2, $3, 'a claim', $4, 'self')`,
        [ulid(), ids.oldDoneA, userA, agent],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const user of [userA, userB, userC]) {
      await withUserContext(admin, user, (c) =>
        c.query('DELETE FROM registry."user" WHERE id = $1', [user]),
      );
    }
    await runtime.end();
    await admin.end();
  });

  it('lists only users with a done item older than the interval, and never item data', async () => {
    const res = await runtime.query(
      "SELECT * FROM runtime.work_item_purge_users('30 days', 500, NULL)",
    );
    const listed = (res.rows as { user_id: string }[]).map((r) => r.user_id);
    expect(listed).toEqual(expect.arrayContaining([userA, userB, userC]));
    expect(Object.keys(res.rows[0] as object)).toEqual(['user_id']);
    const young = await runtime.query(
      "SELECT * FROM runtime.work_item_purge_users('500 days', 500, NULL)",
    );
    expect((young.rows as { user_id: string }[]).map((r) => r.user_id)).not.toContain(userA);
    for (const bad of ['NULL', "'-1 day'"]) {
      const none = await runtime.query(
        `SELECT * FROM runtime.work_item_purge_users(${bad}::interval, 500, NULL)`,
      );
      expect(none.rows).toEqual([]);
    }
  });

  it('pages by user id', async () => {
    const first = await runtime.query('SELECT * FROM runtime.work_item_purge_users($1, 1, NULL)', [
      '30 days',
    ]);
    expect(first.rows).toHaveLength(1);
    const after = (first.rows[0] as { user_id: string }).user_id;
    const next = await runtime.query('SELECT * FROM runtime.work_item_purge_users($1, 500, $2)', [
      '30 days',
      after,
    ]);
    expect((next.rows as { user_id: string }[]).every((r) => r.user_id > after)).toBe(true);
  });

  it('is closed to a tenant session: runtime_service cannot read the table, only call the functions', async () => {
    const c = await runtime.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [userA]);
      await expect(c.query('SELECT user_id FROM runtime.work_item')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('deletes old done items of every user, keeps young and open ones, cascades children', async () => {
    const result = await purgeDoneWorkItems(runtime, logger);
    expect(result.failed).toBe(0);
    expect(result.items).toBeGreaterThanOrEqual(3);
    expect(await itemIds(userA)).toEqual([ids.youngDoneA, ids.openA].sort());
    expect(await itemIds(userB)).toEqual([]);
    expect(await itemIds(userC)).toEqual([]);
    const children = await withUserContext(admin, userA, async (c) => ({
      access: (
        await c.query('SELECT 1 FROM runtime.work_item_access WHERE item_id = $1', [ids.oldDoneA])
      ).rowCount,
      facts: (
        await c.query('SELECT 1 FROM runtime.work_item_fact WHERE item_id = $1', [ids.oldDoneA])
      ).rowCount,
    }));
    expect(children).toEqual({ access: 0, facts: 0 });
  });

  it('one pass purges a backlog of more than one batch for a user (0291)', async () => {
    const u = ulid();
    await withUserContext(admin, u, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        u,
        `purge-big-`,
      ]);
      await c.query(
        `INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, done_at)
         SELECT runtime.plan_new_id(), $1, 'bulk ' || n, 'done', $2, now() - make_interval(days => 40 + n)
         FROM generate_series(1, 1100) AS n`,
        [u, agent],
      );
    });
    try {
      const result = await purgeDoneWorkItems(runtime, logger);
      expect(result.failed).toBe(0);
      expect(result.items).toBeGreaterThanOrEqual(1100);
      expect(await itemIds(u)).toEqual([]);
    } finally {
      await withUserContext(admin, u, (c) =>
        c.query('DELETE FROM registry."user" WHERE id = $1', [u]),
      );
    }
  });

  it('a second pass deletes nothing, and the lister then names none of these users', async () => {
    const result = await purgeDoneWorkItems(runtime, logger);
    expect(result.items).toBe(0);
    const res = await runtime.query(
      "SELECT * FROM runtime.work_item_purge_users('30 days', 500, NULL)",
    );
    const listed = (res.rows as { user_id: string }[]).map((r) => r.user_id);
    expect(listed).not.toContain(userA);
    expect(listed).not.toContain(userB);
  });

  it('one user failing does not stop the others, and is counted', async () => {
    const [x, y] = [ulid(), ulid()];
    for (const [i, u] of [x, y].entries()) {
      await withUserContext(admin, u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          u,
          `purge-f${i}-${u}`,
        ]),
      );
      await addItem(u, ulid(), 'done', 40);
    }
    // A pool whose connection for user `x` fails inside the transaction.
    const failing = new pg.Pool({ connectionString: DATABASE_URL });
    failing.on('connect', (c) => void c.query('SET ROLE runtime_service'));
    const flaky = {
      query: failing.query.bind(failing),
      connect: async () => {
        const c = await failing.connect();
        const realQuery = c.query.bind(c) as (...a: unknown[]) => unknown;
        (c as unknown as { query: unknown }).query = (...a: unknown[]) =>
          Array.isArray(a[1]) && a[1][0] === x
            ? Promise.reject(new Error('boom'))
            : realQuery(...a);
        return c;
      },
    } as unknown as pg.Pool;
    try {
      const result = await purgeDoneWorkItems(flaky, logger);
      expect(result.failed).toBe(1);
      // The failure log carries counts and codes, never a user id or the error message.
      const failureLogs = vi
        .mocked(logger.error)
        .mock.calls.filter(
          ([f]) => (f as { event?: string }).event === 'work_item.purge_user_failed',
        );
      expect(failureLogs).toHaveLength(1);
      expect(JSON.stringify(failureLogs[0])).not.toContain(x);
      expect(JSON.stringify(failureLogs[0])).not.toContain('boom');
      expect(failureLogs[0]?.[0]).toMatchObject({ failed: 1, codes: ['none'] });
      expect(await itemIds(x)).toHaveLength(1);
      expect(await itemIds(y)).toEqual([]);
    } finally {
      await failing.end();
      for (const u of [x, y]) {
        await withUserContext(admin, u, (c) =>
          c.query('DELETE FROM registry."user" WHERE id = $1', [u]),
        );
      }
    }
  });

  it('a pass is skipped while another replica holds the advisory lock, and runs after', async () => {
    const other = await admin.connect();
    try {
      await other.query("SELECT pg_advisory_lock(hashtextextended('work-item-purge', 0))");
      const timer = createWorkItemPurgeTimer({ pool: runtime, logger });
      expect(await timer.run()).toEqual({ skipped: true });
      await other.query("SELECT pg_advisory_unlock(hashtextextended('work-item-purge', 0))");
      expect(await timer.run()).toMatchObject({ failed: 0 });
      // The pass released its lock: this session can take it.
      const got = await other.query<{ got: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('work-item-purge', 0)) AS got",
      );
      expect(got.rows[0]?.got).toBe(true);
      await other.query("SELECT pg_advisory_unlock(hashtextextended('work-item-purge', 0))");
    } finally {
      other.release();
    }
  });

  it('the retention is configurable: 31 days keeps an item done 31 days ago minus a day', async () => {
    const u = ulid();
    await withUserContext(admin, u, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, `purge-r-`]),
    );
    const id = ulid();
    await addItem(u, id, 'done', 35);
    try {
      await purgeDoneWorkItems(runtime, logger, 60);
      expect(await itemIds(u)).toEqual([id]);
      await purgeDoneWorkItems(runtime, logger, 31);
      expect(await itemIds(u)).toEqual([]);
    } finally {
      await withUserContext(admin, u, (c) =>
        c.query('DELETE FROM registry."user" WHERE id = $1', [u]),
      );
    }
  });

  it('the kill switch starts no timer and runs no pass', async () => {
    const q = vi.fn();
    const pool = { query: q, connect: q } as unknown as pg.Pool;
    const timer = createWorkItemPurgeTimer({
      pool,
      logger,
      settings: { enabled: false, intervalMinutes: 1, retentionDays: 30 },
    });
    timer.start();
    timer.stop();
    expect(q).not.toHaveBeenCalled();
  });

  it('the timer runs a pass at start and never overlaps two', async () => {
    const timer = createWorkItemPurgeTimer({ pool: runtime, logger });
    const a = timer.run();
    const b = timer.run();
    expect(b).toBe(a);
    expect(await a).toMatchObject({ failed: 0 });
    timer.stop();
  });
});
