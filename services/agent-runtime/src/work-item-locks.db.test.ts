import { withUserContext } from '@magnet/db';
import type { WorkItemWakeLimits } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { checkWorkItemWakeBudget } from './work-item-budget.js';
import type { WorkItemWakeRequest } from './work-item-budget.js';
import { writeWorkItemNotice } from './work-item-notice.js';
import type { WorkItemNoticeRequest } from './work-item-notice.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 60_000;
const LOCK_TIMEOUT = '300ms';
const LIMITS: WorkItemWakeLimits = {
  maxWakesPerItem: 4,
  maxWakesPerRecipient: 2,
  wakeWindowHours: 24,
};

describe.skipIf(!DATABASE_URL)('work-item budget and notice advisory locks (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const owner = ulid();
  const alice = ulid();
  const bob = ulid();

  async function addUser(user: string, agent: string): Promise<void> {
    await withUserContext(admin, user, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `locks-${user}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        user,
      ]);
    });
  }

  beforeAll(() => addUser(userId, owner), TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /** Open a transaction as `user` that stays open, so the locks it takes stay held. */
  async function begin(user = userId, lockTimeout?: string): Promise<pg.PoolClient> {
    const c = await runtime.connect();
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
    if (lockTimeout) await c.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
    return c;
  }

  async function end(c: pg.PoolClient): Promise<void> {
    await c.query('ROLLBACK');
    c.release();
  }

  /** Run `body` in an open transaction that is always rolled back. */
  async function within<T>(
    user: string,
    lockTimeout: string | undefined,
    body: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const c = await begin(user, lockTimeout);
    try {
      return await body(c);
    } finally {
      await end(c);
    }
  }

  const wake = (item: string, recipient: string): WorkItemWakeRequest => ({
    userId,
    itemId: item,
    recipientAgentId: recipient,
    sourceEventId: ulid(),
  });

  describe('wake budget', () => {
    it('takes one lock per item, so two checks of an item queue', async () => {
      const item = ulid();
      const a = await begin();
      try {
        await checkWorkItemWakeBudget(a, wake(item, alice), LIMITS);
        await expect(
          within(userId, LOCK_TIMEOUT, (b) => checkWorkItemWakeBudget(b, wake(item, bob), LIMITS)),
        ).rejects.toThrow(/lock timeout/);
        // Another item and another recipient is not blocked by the first.
        await within(userId, LOCK_TIMEOUT, (b) =>
          checkWorkItemWakeBudget(b, wake(ulid(), bob), LIMITS),
        );
      } finally {
        await end(a);
      }
    });

    it('takes one lock per recipient across items, so two items cannot both read the last slot', async () => {
      const a = await begin();
      try {
        await checkWorkItemWakeBudget(a, wake(ulid(), alice), LIMITS);
        // Another item, the same recipient: queues behind the first check.
        await expect(
          within(userId, LOCK_TIMEOUT, (b) =>
            checkWorkItemWakeBudget(b, wake(ulid(), alice), LIMITS),
          ),
        ).rejects.toThrow(/lock timeout/);
        // Another item, another recipient: not blocked.
        await within(userId, LOCK_TIMEOUT, (b) =>
          checkWorkItemWakeBudget(b, wake(ulid(), bob), LIMITS),
        );
      } finally {
        await end(a);
      }
      // The same recipient is free again once the first transaction ended.
      await within(userId, LOCK_TIMEOUT, (b) =>
        checkWorkItemWakeBudget(b, wake(ulid(), alice), LIMITS),
      );
    });

    it('does not deadlock when items and recipients cross over', async () => {
      const items = [ulid(), ulid(), ulid()];
      const recipients = [alice, bob, ulid()];
      const run = (item: string, recipient: string) =>
        within(userId, undefined, (c) => checkWorkItemWakeBudget(c, wake(item, recipient), LIMITS));
      // Every pair shares an item or a recipient with others, and each runs twice, so a second
      // lock order would meet the first here and Postgres would abort one with a deadlock.
      const pairs = items.flatMap((item) => recipients.map((r) => [item, r] as const));
      const results = await Promise.all([...pairs, ...pairs].map(([item, r]) => run(item, r)));
      expect(results).toHaveLength(pairs.length * 2);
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
    const deps = { limits: LIMITS, now: () => Date.now(), newId: () => ulid() };

    it('locks per user and notice key: a held lock blocks only the same user and key', async () => {
      const otherUser = ulid();
      const otherOwner = ulid();
      await addUser(otherUser, otherOwner);
      const held = notice();
      const holder = await begin(userId);
      try {
        expect(await writeWorkItemNotice(holder, held, deps)).toBeDefined();
        const write = (user: string, req: WorkItemNoticeRequest) =>
          within(user, LOCK_TIMEOUT, (c) => writeWorkItemNotice(c, req, deps));
        // Same user, same key: queues behind the held lock.
        await expect(write(userId, held)).rejects.toThrow(/lock timeout/);
        // Same user, other keys (another item, another scope, another recipient): not blocked.
        const recipientStop = { ...held, scope: 'recipient' as const };
        for (const req of [notice(), recipientStop, { ...recipientStop, recipientAgentId: bob }]) {
          expect(await write(userId, req)).toBeDefined();
        }
        // Another user with the very same key: not blocked.
        const theirs = { ...held, userId: otherUser, ownerAgentId: otherOwner };
        expect(await write(otherUser, theirs)).toBeDefined();
      } finally {
        await end(holder);
      }
    });
  });
});
