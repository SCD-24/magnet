import { latestAgentThread, listAgentThreads, withUserContext } from '@magnet/db';
import type { WorkItemWakeLimits } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { checkWorkItemWakeBudget, countWorkItemWakes, windowStartId } from './work-item-budget.js';
import type { WorkItemWakeRequest } from './work-item-budget.js';
import { workItemNoticeKey, writeWorkItemNotice } from './work-item-notice.js';
import type { WorkItemNoticeRequest } from './work-item-notice.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 60_000;
const HOUR_MS = 3_600_000;
const LIMITS: WorkItemWakeLimits = {
  maxWakesPerItem: 4,
  maxWakesPerRecipient: 2,
  wakeWindowHours: 24,
};

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, now(), $5, 'test', 'system')`;
const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, user_id, mode, delegation_depth, source_event_id, work_item_id)
  VALUES ($1, $2, $3, 'normal', 0, $4, $5)`;

describe.skipIf(!DATABASE_URL)('work-item wake budget and notice against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const owner = ulid();
  // The recipient count spans items, so each test that counts uses agents of its own.
  let alice = ulid();
  let bob = ulid();
  beforeEach(() => {
    alice = ulid();
    bob = ulid();
  });

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `budget-${userId}`,
      ]);
      for (const id of [owner]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /**
   * Run `fn` in a transaction that is always rolled back, in the user's context. The budget tests
   * insert work_item.transitioned events, and that type is read across tenants by another test, so
   * none of them may be committed.
   */
  async function inTx(fn: (c: pg.PoolClient) => Promise<void>): Promise<void> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [userId]);
      await fn(c);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  /** Run `fn` as runtime_service, the role of the subscriber. */
  async function asRuntime<T>(c: pg.PoolClient, fn: () => Promise<T>): Promise<T> {
    await c.query('SET LOCAL ROLE runtime_service');
    try {
      return await fn();
    } finally {
      await c.query('RESET ROLE');
    }
  }

  /** A work_item.transitioned event and one wake task per recipient; returns the event id. */
  async function wake(
    c: pg.PoolClient,
    item: string,
    recipients: string[],
    at = Date.now(),
  ): Promise<string> {
    const eventId = ulid(at);
    await c.query(INSERT_EVENT, [eventId, owner, 'work_item.transitioned', '{}', userId]);
    for (const recipient of recipients) {
      await c.query(INSERT_TASK, [ulid(at), recipient, userId, eventId, item]);
    }
    return eventId;
  }

  /** The task that created the item: bound to it, woken by a chat message. */
  async function creatorTask(c: pg.PoolClient, item: string, agent = owner): Promise<void> {
    const message = ulid();
    await c.query(INSERT_EVENT, [message, agent, 'message.received', '{}', userId]);
    await c.query(INSERT_TASK, [ulid(), agent, userId, message, item]);
  }

  const request = (item: string, recipient: string, sourceEventId = ulid()) =>
    ({
      userId,
      itemId: item,
      recipientAgentId: recipient,
      sourceEventId,
    }) satisfies WorkItemWakeRequest;

  const check = (
    c: pg.PoolClient,
    item: string,
    recipient: string,
    sourceEventId?: string,
    nowMs?: number,
  ) =>
    asRuntime(c, () =>
      checkWorkItemWakeBudget(c, request(item, recipient, sourceEventId), LIMITS, nowMs),
    );

  const counts = (c: pg.PoolClient, item: string, recipient: string) =>
    asRuntime(c, () =>
      countWorkItemWakes(
        c,
        request(item, recipient),
        windowStartId(Date.now(), LIMITS.wakeWindowHours),
      ),
    );

  it('does not count the task that created the item', async () => {
    await inTx(async (c) => {
      const item = ulid();
      await creatorTask(c, item);
      await creatorTask(c, item, alice);
      expect(await counts(c, item, owner)).toEqual({ item: 0, recipient: 0 });
      expect((await check(c, item, owner)).allowed).toBe(true);
      // The first real wake is counted, next to the creator task that is not.
      await wake(c, item, [owner]);
      expect(await counts(c, item, owner)).toEqual({ item: 1, recipient: 1 });
    });
  });

  it('counts per item and per recipient, each on its own', async () => {
    await inTx(async (c) => {
      const item = ulid();
      const other = ulid();
      await wake(c, item, [alice]);
      await wake(c, item, [alice, bob]);
      await wake(c, other, [alice]);
      // Alice: 3 wakes across two items; the item has 3 wake tasks (2 for Alice, 1 for Bob).
      expect(await counts(c, item, alice)).toEqual({ item: 3, recipient: 3 });
      expect(await counts(c, item, bob)).toEqual({ item: 3, recipient: 1 });
      expect(await counts(c, other, bob)).toEqual({ item: 1, recipient: 1 });
    });
  });

  it('stops at the item cap for everyone and at the recipient cap for one agent', async () => {
    await inTx(async (c) => {
      const item = ulid();
      await wake(c, item, [alice]);
      await wake(c, item, [alice]);
      expect(await check(c, item, alice)).toMatchObject({ allowed: false, scope: 'recipient' });
      expect((await check(c, item, bob)).allowed).toBe(true);

      await wake(c, item, [bob]);
      await wake(c, item, [bob]);
      expect(await check(c, item, ulid())).toMatchObject({ allowed: false, scope: 'item' });
      // Another item has its own count; Alice's cap still holds there, a new agent has room.
      expect((await check(c, ulid(), ulid())).allowed).toBe(true);
      expect(await check(c, ulid(), alice)).toMatchObject({ allowed: false, scope: 'recipient' });
    });
  });

  it('allows every wake, and runs no count, when both caps are 0', async () => {
    const off: WorkItemWakeLimits = { ...LIMITS, maxWakesPerItem: 0, maxWakesPerRecipient: 0 };
    await inTx(async (c) => {
      const item = ulid();
      for (let i = 0; i < 20; i += 1) await wake(c, item, [alice]);
      const decision = await asRuntime(c, () =>
        checkWorkItemWakeBudget(c, request(item, alice), off),
      );
      expect(decision).toEqual({ allowed: true, counts: { item: 0, recipient: 0 } });
      // The same state is refused once a cap is set again.
      expect(await check(c, item, alice)).toMatchObject({ allowed: false, scope: 'item' });
    });
  });

  it('enforces only the cap that is set when the other is 0', async () => {
    const itemOff: WorkItemWakeLimits = { ...LIMITS, maxWakesPerItem: 0 };
    await inTx(async (c) => {
      const item = ulid();
      await wake(c, item, [alice]);
      await wake(c, item, [alice]);
      const decide = (recipient: string) =>
        asRuntime(c, () => checkWorkItemWakeBudget(c, request(item, recipient), itemOff));
      expect(await decide(alice)).toMatchObject({ allowed: false, scope: 'recipient' });
      expect((await decide(bob)).allowed).toBe(true);
    });
  });

  it('counts only wakes inside the rolling window', async () => {
    await inTx(async (c) => {
      const item = ulid();
      await wake(c, item, [alice], Date.now() - 25 * HOUR_MS);
      await wake(c, item, [alice], Date.now() - 23 * HOUR_MS);
      expect(await counts(c, item, alice)).toEqual({ item: 1, recipient: 1 });
      const later = Date.now() + 2 * HOUR_MS;
      expect(await check(c, item, alice, undefined, later)).toMatchObject({
        allowed: true,
        counts: { item: 0, recipient: 0 },
      });
    });
  });

  it('never counts a replay against itself', async () => {
    await inTx(async (c) => {
      const item = ulid();
      // Alice already has her task for the first event; two more wakes went to Bob.
      const first = await wake(c, item, [alice]);
      const second = await wake(c, item, [bob]);
      await wake(c, item, [bob]);
      const replay = await check(c, item, alice, first);
      expect(replay).toMatchObject({ allowed: true, counts: { item: 2, recipient: 0 } });
      // The same event decided again gives the same answer.
      expect(await check(c, item, alice, first)).toEqual(replay);
      // A different event for Alice is a new wake and counts her earlier one.
      expect((await check(c, item, alice, second)).counts).toEqual({ item: 3, recipient: 1 });
    });
  });

  it('decides a replay at the cap as it did the first time', async () => {
    await inTx(async (c) => {
      const item = ulid();
      for (let i = 0; i < LIMITS.maxWakesPerItem - 1; i += 1) await wake(c, item, [ulid()]);
      const lastOwner = ulid();
      const last = await wake(c, item, [lastOwner]);
      // The item holds its 4 wakes: a new event is stopped, the last event's replay is not.
      expect(await check(c, item, ulid())).toMatchObject({ allowed: false, scope: 'item' });
      expect(await check(c, item, lastOwner, last)).toMatchObject({
        allowed: true,
        counts: { item: LIMITS.maxWakesPerItem - 1 },
      });
    });
  });

  describe('notice', () => {
    const notice = (over: Partial<WorkItemNoticeRequest> = {}): WorkItemNoticeRequest => ({
      userId,
      itemId: ulid(),
      ownerAgentId: owner,
      originRoomId: null,
      scope: 'item',
      recipientAgentId: alice,
      counts: { item: 4, recipient: 1 },
      ...over,
    });
    const write = (req: WorkItemNoticeRequest, now = Date.now()) =>
      withUserContext(runtime, userId, (c) =>
        writeWorkItemNotice(c, req, { limits: LIMITS, now: () => now, newId: () => ulid(now) }),
      );
    const eventsOf = (req: WorkItemNoticeRequest) =>
      withUserContext(admin, userId, async (c) => {
        const res = await c.query(
          `SELECT agent_id, task_id, trust, source, payload FROM event_log.event
            WHERE type = 'agent.reply' AND payload->'notice'->>'noticeKey' = $1`,
          [workItemNoticeKey(req)],
        );
        return res.rows;
      });

    it('writes a fixed-text agent.reply from the owner, with no task', async () => {
      const req = notice();
      const written = await write(req);
      expect(written?.text).toBe(
        `Work item ${req.itemId} reached its wake limit: 4 of 4 wakes in the last 24 hours. ` +
          'Further changes to it do not wake anyone until the window rolls. The states agents ' +
          'set are kept, and approving a held wake does not wake the agent.',
      );
      const [row] = await eventsOf(req);
      expect(row).toMatchObject({ agent_id: owner, task_id: null, trust: 'system' });
      expect(row.source).toBe('agent-runtime');
      expect(row.payload).toEqual(written);
      expect(Object.keys(row.payload).sort()).toEqual(
        ['agentId', 'notice', 'text', 'threadId', 'via'].sort(),
      );
    });

    it('writes once per window, then again after the window rolls', async () => {
      const req = notice();
      expect(await write(req)).toBeDefined();
      expect(await write(req)).toBeUndefined();
      expect(await write(req, Date.now() + 2 * HOUR_MS)).toBeUndefined();
      expect(await eventsOf(req)).toHaveLength(1);
      expect(await write(req, Date.now() + 25 * HOUR_MS)).toBeDefined();
      expect(await eventsOf(req)).toHaveLength(2);
    });

    it('writes once under concurrent callers', async () => {
      const req = notice();
      const results = await Promise.all(Array.from({ length: 6 }, () => write(req)));
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
      expect(await eventsOf(req)).toHaveLength(1);
    });

    it('keeps a notice per item, per scope and per recipient', async () => {
      const base = notice();
      const sameItemRecipient = { ...base, scope: 'recipient' as const };
      const bobStop = { ...sameItemRecipient, recipientAgentId: bob };
      const otherItem = notice();
      for (const req of [base, sameItemRecipient, bobStop, otherItem]) {
        expect(await write(req)).toBeDefined();
      }
      expect(await write(bobStop)).toBeUndefined();
      expect(await write(sameItemRecipient)).toBeUndefined();
      const text = (await write({ ...bobStop, recipientAgentId: ulid() }))?.text;
      expect(text).toContain('An agent on work item');
      expect(text).toContain('1 of 2 work-item wakes');
    });

    it("goes to the owner's latest 1:1 thread, and a new thread that listAgentThreads finds", async () => {
      const lonely = ulid();
      const first = await withUserContext(runtime, userId, async (c) => ({
        before: await latestAgentThread(c, userId, lonely),
      }));
      expect(first.before).toBeNull();
      await withUserContext(admin, userId, (c) =>
        c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
          lonely,
          userId,
        ]),
      );
      const fresh = await write(notice({ ownerAgentId: lonely }));
      const threads = await withUserContext(runtime, userId, (c) =>
        listAgentThreads(c, userId, lonely, 5),
      );
      expect(threads.map((t) => t.thread_id)).toEqual([fresh?.threadId]);

      // With a chat thread already there, the notice joins it.
      const chat = ulid();
      await withUserContext(admin, userId, (c) =>
        c.query(INSERT_EVENT, [
          ulid(),
          lonely,
          'message.received',
          JSON.stringify({ threadId: chat, targetAgentId: lonely }),
          userId,
        ]),
      );
      const joined = await write(notice({ ownerAgentId: lonely }));
      expect(joined?.threadId).toBe(chat);
    });

    it('goes to the origin room while the owner is a member, and to its chat once it left', async () => {
      const room = ulid();
      await withUserContext(admin, userId, async (c) => {
        await c.query(`INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, 'Room')`, [
          room,
          userId,
        ]);
        await c.query(
          `INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)`,
          [room, userId, owner],
        );
      });
      const inRoom = await write(notice({ originRoomId: room }));
      expect(inRoom?.threadId).toBe(room);

      await withUserContext(admin, userId, (c) =>
        c.query('DELETE FROM runtime.room_member WHERE room_id = $1 AND agent_id = $2', [
          room,
          owner,
        ]),
      );
      const left = await write(notice({ originRoomId: room }));
      expect(left?.threadId).not.toBe(room);
    });
  });
});
