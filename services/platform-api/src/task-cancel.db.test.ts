/**
 * Task cancel over real Postgres RLS and the real event-insert role: one task.cancel_requested
 * row per accepted request with the deduplicated ids, user trust and the caller's id; unknown and
 * other users' tasks are refused with nothing written.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it. It runs in
 * the DB CI job.
 */
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startRoomsHarness } from './rooms-harness.js';
import type { RoomsHarness } from './rooms-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_ACCEPTED = 202;
const HTTP_NOT_FOUND = 404;

describe.skipIf(databaseUrl === undefined)('task cancel (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  /** A task.created of user A's agent, the way agent-runtime writes it. */
  const task = async (): Promise<string> => {
    const taskId = ulid();
    const payload = { taskId, ownerAgentId: h.agentA, threadId: ulid() };
    await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'task.created', $2, now(), $3, 'agent-runtime', 'system')`,
        [ulid(), JSON.stringify(payload), h.userA],
      ),
    );
    return taskId;
  };
  const cancel = (taskIds: string[], user: 'a' | 'b' = 'a'): Promise<Response> =>
    h.call('POST', '/v1/tasks:cancel', user, { task_ids: taskIds });
  /** Every task.cancel_requested naming `taskId` that `userId` can read. */
  const stored = async (taskId: string, userId = h.userA): Promise<unknown[]> => {
    const r = await withUserContext(h.admin, userId, (c) =>
      c.query(
        `SELECT payload, user_id, source, trust FROM event_log.event
         WHERE type = 'task.cancel_requested' AND payload->'taskIds' ? $1`,
        [taskId],
      ),
    );
    return r.rows;
  };

  it('writes one event with the deduplicated ids, the caller and user trust', async () => {
    const [one, two] = [await task(), await task()];
    const res = await cancel([one, two, one]);
    expect(res.status).toBe(HTTP_ACCEPTED);
    expect(await res.json()).toEqual({ task_ids: [one, two] });
    expect(await stored(one)).toEqual([
      {
        payload: { taskIds: [one, two], reason: 'user' },
        user_id: h.userA,
        source: 'platform-api',
        trust: 'user',
      },
    ]);
  });

  it('is 404 with nothing written for another user’s task or an unknown one', async () => {
    const mine = await task();
    expect((await cancel([mine], 'b')).status).toBe(HTTP_NOT_FOUND);
    expect((await cancel([mine, ulid()])).status).toBe(HTTP_NOT_FOUND);
    expect(await stored(mine)).toHaveLength(0);
    expect(await stored(mine, h.userB)).toHaveLength(0);
  });
});
