/**
 * Task feedback over real Postgres RLS: the first vote is stored once, a repeat or concurrent vote
 * answers the first verdict without a second row, and unknown, other users' and unfinished tasks
 * are refused.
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
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

describe.skipIf(databaseUrl === undefined)('task feedback (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  const seed = (type: string, payload: object): Promise<unknown> =>
    withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), type, JSON.stringify(payload), h.userA],
      ),
    );
  /** A task of user A's agent; finished with `task.completed` unless `end` says otherwise. */
  const task = async (end: string | null = 'task.completed'): Promise<string> => {
    const taskId = ulid();
    const threadId = ulid();
    await seed('task.created', { taskId, ownerAgentId: h.agentA, threadId });
    if (end !== null) await seed(end, { taskId, threadId });
    return taskId;
  };
  const vote = (taskId: string, verdict: unknown, user: 'a' | 'b' = 'a'): Promise<Response> =>
    h.call('POST', `/v1/tasks/${taskId}/feedback`, user, { verdict });
  const stored = async (taskId: string): Promise<unknown[]> => {
    const r = await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `SELECT payload, source, trust FROM event_log.event
         WHERE type = 'task.feedback' AND payload->>'taskId' = $1`,
        [taskId],
      ),
    );
    return r.rows;
  };

  it('stores the first vote with the task’s agent and thread, trust user', async () => {
    const taskId = await task();
    const res = await vote(taskId, 'up');
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({ taskId, verdict: 'up' });
    expect(await stored(taskId)).toEqual([
      {
        payload: { taskId, threadId: expect.any(String), agentId: h.agentA, verdict: 'up' },
        source: 'platform-api',
        trust: 'user',
      },
    ]);
  });

  it('accepts a vote on a failed task', async () => {
    expect((await vote(await task('task.failed'), 'down')).status).toBe(HTTP_OK);
  });

  it('answers a repeat with the first verdict and keeps one row', async () => {
    const taskId = await task();
    await vote(taskId, 'down');
    const again = await vote(taskId, 'up');
    expect(again.status).toBe(HTTP_OK);
    expect(await again.json()).toEqual({ taskId, verdict: 'down' });
    expect(await stored(taskId)).toHaveLength(1);
  });

  it('stores one row for concurrent votes and answers both with the winner', async () => {
    const taskId = await task();
    const results = await Promise.all([vote(taskId, 'up'), vote(taskId, 'down')]);
    const bodies = await Promise.all(results.map((r) => r.json() as Promise<{ verdict: string }>));
    expect(results.map((r) => r.status)).toEqual([HTTP_OK, HTTP_OK]);
    expect(bodies[0]?.verdict).toBe(bodies[1]?.verdict);
    expect(await stored(taskId)).toHaveLength(1);
  });

  it('is 404 for an unknown task and for another user’s task', async () => {
    const taskId = await task();
    expect((await vote(ulid(), 'up')).status).toBe(HTTP_NOT_FOUND);
    expect((await vote(taskId, 'up', 'b')).status).toBe(HTTP_NOT_FOUND);
    expect(await stored(taskId)).toHaveLength(0);
  });

  it('is 409 task_not_finished before the task completes or fails', async () => {
    const taskId = await task(null);
    const res = await vote(taskId, 'up');
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ error: 'task_not_finished' });
    expect(await stored(taskId)).toHaveLength(0);
  });

  it('is 400 for a bad verdict', async () => {
    const taskId = await task();
    expect((await vote(taskId, 'meh')).status).toBe(HTTP_BAD_REQUEST);
    expect(await stored(taskId)).toHaveLength(0);
  });
});
