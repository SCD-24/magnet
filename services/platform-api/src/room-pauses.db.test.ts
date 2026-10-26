/**
 * Room pause resume over real Postgres RLS: the held agents are resumed once, concurrent and
 * repeat calls record one event, members who left are skipped, and other users' rooms and unknown
 * pauses are 404.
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

interface Resumed {
  resumedAgentIds: string[];
  skippedAgentIds: string[];
  alreadyResumed: boolean;
}

describe.skipIf(databaseUrl === undefined)('room pause resume (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  /** A room of user A's two agents, and a hop_limit drop the way the runtime writes it. */
  const pausedRoom = async (): Promise<{ roomId: string; correlationId: string }> => {
    const body = { title: 'Team', agent_ids: [h.agentA, h.agentA2] };
    const roomId = ((await (await h.call('POST', '/v1/rooms', 'a', body)).json()) as { id: string })
      .id;
    const correlationId = ulid();
    const payload = {
      ...{ reason: 'hop_limit', stage: 'delivery', userId: h.userA, messageId: ulid() },
      ...{ senderAgentId: h.agentA, recipientAgentId: h.agentA2, senderTaskId: ulid() },
      ...{ threadId: roomId, correlationId, hop: 5, limit: 4, heldAgentIds: [h.agentA2] },
    };
    await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'agent.message.dropped', $2, now(), $3, 'agent-runtime', 'system')`,
        [ulid(), JSON.stringify(payload), h.userA],
      ),
    );
    return { roomId, correlationId };
  };
  const resume = (
    roomId: string,
    correlationId: string,
    user: 'a' | 'b' = 'a',
  ): Promise<Response> =>
    h.call('POST', `/v1/rooms/${roomId}/pauses/${correlationId}/resume`, user);
  const resumedEvents = async (roomId: string): Promise<number> => {
    const r = await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `SELECT count(*)::int AS n FROM event_log.event
         WHERE type = 'room.pause_resumed' AND payload->>'threadId' = $1`,
        [roomId],
      ),
    );
    return (r.rows[0] as { n: number }).n;
  };

  it('resumes exactly the held agents and records one event', async () => {
    const { roomId, correlationId } = await pausedRoom();
    const res = await resume(roomId, correlationId);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({
      resumedAgentIds: [h.agentA2],
      skippedAgentIds: [],
      alreadyResumed: false,
    });
    expect(await resumedEvents(roomId)).toBe(1);
  });

  it('answers a second call alreadyResumed and inserts nothing', async () => {
    const { roomId, correlationId } = await pausedRoom();
    await resume(roomId, correlationId);
    const again = await resume(roomId, correlationId);
    expect(again.status).toBe(HTTP_OK);
    expect(await again.json()).toEqual({
      resumedAgentIds: [],
      skippedAgentIds: [],
      alreadyResumed: true,
    });
    expect(await resumedEvents(roomId)).toBe(1);
  });

  it('inserts one event for two concurrent calls', async () => {
    const { roomId, correlationId } = await pausedRoom();
    const results = await Promise.all([
      resume(roomId, correlationId),
      resume(roomId, correlationId),
    ]);
    const bodies = await Promise.all(results.map((r) => r.json() as Promise<Resumed>));
    expect(results.map((r) => r.status)).toEqual([HTTP_OK, HTTP_OK]);
    expect(bodies.filter((b) => !b.alreadyResumed)).toHaveLength(1);
    expect(await resumedEvents(roomId)).toBe(1);
  });

  it('lists a held agent that left the room as skipped', async () => {
    const { roomId, correlationId } = await pausedRoom();
    const left = await h.call('DELETE', `/v1/rooms/${roomId}/members/${h.agentA2}`, 'a');
    expect(left.status).toBeLessThan(HTTP_BAD_REQUEST);
    const body = (await (await resume(roomId, correlationId)).json()) as Resumed;
    expect(body).toEqual({
      resumedAgentIds: [],
      skippedAgentIds: [h.agentA2],
      alreadyResumed: false,
    });
  });

  it('is 404 for another user’s room and for an unknown pause', async () => {
    const { roomId, correlationId } = await pausedRoom();
    expect((await resume(roomId, correlationId, 'b')).status).toBe(HTTP_NOT_FOUND);
    expect((await resume(roomId, ulid())).status).toBe(HTTP_NOT_FOUND);
    expect(await resumedEvents(roomId)).toBe(0);
  });

  it('is 400 for non-ULID params', async () => {
    const { roomId, correlationId } = await pausedRoom();
    expect((await resume('nope', correlationId)).status).toBe(HTTP_BAD_REQUEST);
    expect((await resume(roomId, 'nope')).status).toBe(HTTP_BAD_REQUEST);
  });
});
