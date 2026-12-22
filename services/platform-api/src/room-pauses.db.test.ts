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

interface Resumed {
  resumedAgentIds: string[];
  skippedAgentIds: string[];
  alreadyResumed: boolean;
}

interface Paused {
  pause: { id: string; correlationId: string };
  alreadyPaused: boolean;
}

describe.skipIf(databaseUrl === undefined)('room pause resume (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  const newRoom = async (): Promise<string> => {
    const body = { title: 'Team', agent_ids: [h.agentA, h.agentA2] };
    return ((await (await h.call('POST', '/v1/rooms', 'a', body)).json()) as { id: string }).id;
  };
  const pausedRoom = async (
    reason: 'hop_limit' | 'wake_limit' = 'hop_limit',
    withReply = true,
  ): Promise<{ roomId: string; correlationId: string }> => {
    const roomId = await newRoom();
    const correlationId = ulid();
    const messageId = ulid();
    const senderTaskId = ulid();
    const payload = {
      ...{ reason, stage: 'delivery', userId: h.userA, messageId },
      ...{ senderAgentId: h.agentA, recipientAgentId: h.agentA2, senderTaskId },
      ...{ threadId: roomId, correlationId, hop: 5, limit: 4, heldAgentIds: [h.agentA2] },
    };
    const reply = { taskId: senderTaskId, threadId: roomId, agentId: h.agentA, text: 'hi @a2' };
    await withUserContext(h.admin, h.userA, async (c) => {
      if (withReply) {
        await c.query(
          `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, 'agent.reply', $2, now(), $3, 'agent-worker', 'untrusted')`,
          [messageId, JSON.stringify(reply), h.userA],
        );
      }
      await c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'agent.message.dropped', $2, now(), $3, 'agent-runtime', 'system')`,
        [ulid(), JSON.stringify(payload), h.userA],
      );
    });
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

  it('resumes a wake_limit pause the same way as hop_limit', async () => {
    const { roomId, correlationId } = await pausedRoom('wake_limit');
    const res = await resume(roomId, correlationId);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({
      resumedAgentIds: [h.agentA2],
      skippedAgentIds: [],
      alreadyResumed: false,
    });
    expect(await resumedEvents(roomId)).toBe(1);
  });

  it('is 404 when a wake_limit drop does not reference a room agent.reply event', async () => {
    const { roomId, correlationId } = await pausedRoom('wake_limit', false);
    const res = await resume(roomId, correlationId);
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(await resumedEvents(roomId)).toBe(0);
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

  describe('user pause', () => {
    const pause = (roomId: string, user: 'a' | 'b' = 'a'): Promise<Response> =>
      h.call('POST', `/v1/rooms/${roomId}/pauses`, user);
    const pausedEvents = async (roomId: string): Promise<{ id: string; payload: unknown }[]> => {
      const r = await withUserContext(h.admin, h.userA, (c) =>
        c.query<{ id: string; payload: unknown }>(
          `SELECT id, payload FROM event_log.event
           WHERE type = 'room.paused' AND payload->>'roomId' = $1 ORDER BY id`,
          [roomId],
        ),
      );
      return r.rows;
    };
    const activePause = async (roomId: string): Promise<unknown> =>
      (
        (await (await h.call('GET', `/v1/rooms/${roomId}`, 'a')).json()) as {
          active_pause: unknown;
        }
      ).active_pause;
    const wakeHeld = (roomId: string, pauseId: string, agentId: string): Promise<unknown> =>
      withUserContext(h.admin, h.userA, (c) =>
        c.query(
          `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, 'room.wake_held', $2, now(), $3, 'agent-runtime', 'system')`,
          [ulid(), JSON.stringify({ roomId, pauseId, sourceEventId: ulid(), agentId }), h.userA],
        ),
      );

    it('pauses a room once and answers a repeat call with the same pause', async () => {
      const roomId = await newRoom();
      expect(await activePause(roomId)).toBeNull();
      const first = await pause(roomId);
      expect(first.status).toBe(HTTP_OK);
      const { pause: made, alreadyPaused } = (await first.json()) as Paused;
      expect(alreadyPaused).toBe(false);
      expect(made.correlationId).toBe(made.id);
      expect(await pausedEvents(roomId)).toEqual([
        {
          id: made.id,
          payload: { roomId, threadId: roomId, correlationId: made.id, source: 'user' },
        },
      ]);
      const again = await pause(roomId);
      expect(await again.json()).toEqual({ pause: made, alreadyPaused: true });
      expect(await pausedEvents(roomId)).toHaveLength(1);
      expect(await activePause(roomId)).toEqual(made);
    });

    it('records one pause for two concurrent calls', async () => {
      const roomId = await newRoom();
      const results = await Promise.all([pause(roomId), pause(roomId)]);
      expect(results.map((r) => r.status)).toEqual([HTTP_OK, HTTP_OK]);
      const bodies = await Promise.all(results.map((r) => r.json() as Promise<Paused>));
      expect(bodies.filter((b) => !b.alreadyPaused)).toHaveLength(1);
      expect(bodies[0]?.pause).toEqual(bodies[1]?.pause);
      expect(await pausedEvents(roomId)).toHaveLength(1);
    });

    it('is 409 for an archived room and records nothing', async () => {
      const roomId = await newRoom();
      const archived = { archived: true, expected_version: 1 };
      expect((await h.call('PATCH', `/v1/rooms/${roomId}`, 'a', archived)).status).toBe(HTTP_OK);
      const res = await pause(roomId);
      expect(res.status).toBe(HTTP_CONFLICT);
      expect(await res.json()).toMatchObject({ code: 'room_archived' });
      expect(await pausedEvents(roomId)).toHaveLength(0);
    });

    it('resumes a pause that held no agent once, then pauses anew', async () => {
      const roomId = await newRoom();
      const made = ((await (await pause(roomId)).json()) as Paused).pause;
      const res = await resume(roomId, made.correlationId);
      expect(res.status).toBe(HTTP_OK);
      const none = { resumedAgentIds: [], skippedAgentIds: [] };
      expect(await res.json()).toEqual({ ...none, alreadyResumed: false });
      expect(await (await resume(roomId, made.correlationId)).json()).toEqual({
        ...none,
        alreadyResumed: true,
      });
      expect(await resumedEvents(roomId)).toBe(1);
      expect(await activePause(roomId)).toBeNull();
      const next = (await (await pause(roomId)).json()) as Paused;
      expect(next.alreadyPaused).toBe(false);
      expect(next.pause.id).not.toBe(made.id);
    });

    it('resumes the held members once and skips held agents that left', async () => {
      const roomId = await newRoom();
      const made = ((await (await pause(roomId)).json()) as Paused).pause;
      const outsider = await h.newAgent('a');
      await wakeHeld(roomId, made.id, h.agentA2);
      await wakeHeld(roomId, made.id, h.agentA2);
      await wakeHeld(roomId, made.id, outsider);
      const results = await Promise.all([
        resume(roomId, made.correlationId),
        resume(roomId, made.correlationId),
      ]);
      const bodies = await Promise.all(results.map((r) => r.json() as Promise<Resumed>));
      expect(bodies.filter((b) => !b.alreadyResumed)).toEqual([
        { resumedAgentIds: [h.agentA2], skippedAgentIds: [outsider], alreadyResumed: false },
      ]);
      expect(await resumedEvents(roomId)).toBe(1);
    });

    it('is 404 for another user and 400 for a non-ULID room id', async () => {
      const roomId = await newRoom();
      expect((await pause(roomId, 'b')).status).toBe(HTTP_NOT_FOUND);
      expect(await pausedEvents(roomId)).toHaveLength(0);
      const made = ((await (await pause(roomId)).json()) as Paused).pause;
      expect((await resume(roomId, made.correlationId, 'b')).status).toBe(HTTP_NOT_FOUND);
      expect(await resumedEvents(roomId)).toBe(0);
      expect((await h.call('GET', `/v1/rooms/${roomId}`, 'b')).status).toBe(HTTP_NOT_FOUND);
      expect((await pause('nope')).status).toBe(HTTP_BAD_REQUEST);
    });
  });
});
