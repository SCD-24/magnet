/**
 * Room API end to end over real Postgres RLS: CRUD and member round trips, optimistic
 * concurrency, the member limit, the lead rule, the room transcript and cross-user isolation.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it. It runs in
 * the DB CI job.
 */
import { withUserContext } from '@magnet/db';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startRoomsHarness } from './rooms-harness.js';
import type { Caller, RoomsHarness } from './rooms-harness.js';
import { insertAgentMessage } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const MAX_MEMBERS = 8;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const MISSING = '01J0000000000000000000ZZZZ';
// Monotonic so back-to-back events within one millisecond still sort in insertion order.
const ulid = monotonicFactory();

interface Member {
  room_id: string;
  agent_id: string;
  wake: string;
}
interface RoomJson {
  id: string;
  title: string;
  lead_agent_id: string | null;
  archived_at: string | null;
  version: number;
  members: Member[];
}

describe.skipIf(databaseUrl === undefined)('rooms API (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  const create = async (over: Record<string, unknown> = {}): Promise<RoomJson> => {
    const body = { title: 'Team', agent_ids: [h.agentA, h.agentA2], ...over };
    const res = await h.call('POST', '/v1/rooms', 'a', body);
    expect(res.status).toBe(HTTP_CREATED);
    return (await res.json()) as RoomJson;
  };
  const codeOf = async (res: Response): Promise<string> =>
    ((await res.json()) as { code: string }).code;
  const seed = async (
    userId: string,
    type: string,
    payload: Record<string, unknown>,
    taskId: string | null = null,
  ): Promise<string> => {
    const id = ulid();
    await withUserContext(h.admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, $4, now(), $5, 'agent-runtime', 'system')`,
        [id, taskId, type, JSON.stringify(payload), userId],
      ),
    );
    return id;
  };

  it('round-trips create, get, list, update and archive', async () => {
    const room = await create({ lead_agent_id: h.agentA, wake: 'all' });
    expect(room).toMatchObject({ title: 'Team', lead_agent_id: h.agentA, version: 1 });
    expect(room.archived_at).toBeNull();
    expect(room.members.map((m) => m.agent_id).sort()).toEqual([h.agentA, h.agentA2].sort());
    expect(room.members.every((m) => m.wake === 'all')).toBe(true);

    const got = (await (await h.call('GET', `/v1/rooms/${room.id}`, 'a')).json()) as RoomJson;
    expect(got.members).toHaveLength(2);
    const list = await h.call('GET', '/v1/rooms', 'a');
    const page = (await list.json()) as { rooms: RoomJson[]; nextPageToken: string };
    expect(page.rooms.map((r) => r.id)).toContain(room.id);

    const patched = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
      title: 'Renamed',
      lead_agent_id: h.agentA2,
      expected_version: 1,
    });
    expect(patched.status).toBe(HTTP_OK);
    expect(await patched.json()).toMatchObject({
      title: 'Renamed',
      lead_agent_id: h.agentA2,
      version: 2,
    });

    const archived = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
      archived: true,
      expected_version: 2,
    });
    const archivedRoom = (await archived.json()) as RoomJson;
    expect(archivedRoom.archived_at).not.toBeNull();
    const visible = await h.call('GET', '/v1/rooms', 'a');
    const ids = ((await visible.json()) as { rooms: RoomJson[] }).rooms.map((r) => r.id);
    expect(ids).not.toContain(room.id);
    const all = await h.call('GET', '/v1/rooms?include_archived=true', 'a');
    const allIds = ((await all.json()) as { rooms: RoomJson[] }).rooms.map((r) => r.id);
    expect(allIds).toContain(room.id);

    const restored = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
      archived: false,
      expected_version: 3,
    });
    expect(await restored.json()).toMatchObject({ archived_at: null, lead_agent_id: h.agentA2 });
  });

  it('pages the list newest first with nextPageToken', async () => {
    const first = await create({ title: 'p1' });
    const second = await create({ title: 'p2' });
    const one = await h.call('GET', '/v1/rooms?limit=1', 'a');
    const page = (await one.json()) as { rooms: RoomJson[]; nextPageToken: string };
    expect(page.rooms.map((r) => r.id)).toEqual([second.id]);
    expect(page.nextPageToken).toBe(second.id);
    const next = await h.call('GET', `/v1/rooms?limit=1&pageToken=${second.id}`, 'a');
    const two = (await next.json()) as { rooms: RoomJson[] };
    expect(two.rooms.map((r) => r.id)).toEqual([first.id]);
  });

  it('filters the list to the open rooms an agent is a member of', async () => {
    const solo = await create({ title: 'solo', agent_ids: [h.agentA] });
    const other = await create({ title: 'other', agent_ids: [h.agentA2] });
    const gone = await create({ title: 'gone', agent_ids: [h.agentA] });
    await h.call('PATCH', `/v1/rooms/${gone.id}`, 'a', { archived: true, expected_version: 1 });
    const ids = async (user: Caller): Promise<string[]> => {
      const res = await h.call('GET', `/v1/rooms?agent_id=${h.agentA}`, user);
      expect(res.status).toBe(HTTP_OK);
      return ((await res.json()) as { rooms: RoomJson[] }).rooms.map((r) => r.id);
    };
    const mine = await ids('a');
    expect(mine).toContain(solo.id);
    expect(mine).not.toContain(other.id);
    expect(mine).not.toContain(gone.id);
    expect(await ids('b')).toEqual([]);
  });

  it('refuses a stale expected_version with 409 version_conflict', async () => {
    const room = await create();
    const ok = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
      title: 'v2',
      expected_version: 1,
    });
    expect(ok.status).toBe(HTTP_OK);
    const stale = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
      title: 'v3',
      expected_version: 1,
    });
    expect(stale.status).toBe(HTTP_CONFLICT);
    const body = (await stale.json()) as { code: string; room: { title: string } };
    expect(body.code).toBe('version_conflict');
    expect(body.room.title).toBe('v2');
  });

  it('adds, re-wakes and removes members', async () => {
    const room = await create({ agent_ids: [h.agentA], lead_agent_id: h.agentA });
    const path = `/v1/rooms/${room.id}/members/${h.agentA2}`;
    const added = await h.call('PUT', path, 'a', { wake: 'all' });
    expect(added.status).toBe(HTTP_CREATED);
    expect(await added.json()).toMatchObject({ agent_id: h.agentA2, wake: 'all' });
    const changed = await h.call('PUT', path, 'a', { wake: 'mention' });
    expect(changed.status).toBe(HTTP_OK);
    expect(await changed.json()).toMatchObject({ wake: 'mention' });
    expect((await h.call('DELETE', path, 'a')).status).toBe(HTTP_NO_CONTENT);
    expect((await h.call('DELETE', path, 'a')).status).toBe(HTTP_NOT_FOUND);
    const got = (await (await h.call('GET', `/v1/rooms/${room.id}`, 'a')).json()) as RoomJson;
    expect(got.members.map((m) => m.agent_id)).toEqual([h.agentA]);
  });

  it('rejects a non-member lead', async () => {
    const solo = await create({ agent_ids: [h.agentA] });
    const lead = await h.call('PATCH', `/v1/rooms/${solo.id}`, 'a', {
      lead_agent_id: h.agentA2,
      expected_version: 1,
    });
    expect(lead.status).toBe(HTTP_BAD_REQUEST);
    expect(await codeOf(lead)).toBe('invalid_argument');
  });

  it('rejects the 9th member with 409 member_limit', async () => {
    const extra = await Promise.all(Array.from({ length: MAX_MEMBERS }, () => h.newAgent('a')));
    const room = await create({ agent_ids: extra });
    expect(room.members).toHaveLength(MAX_MEMBERS);
    const over = await h.call('PUT', `/v1/rooms/${room.id}/members/${h.agentA}`, 'a', {
      wake: 'all',
    });
    expect(over.status).toBe(HTTP_CONFLICT);
    expect(await codeOf(over)).toBe('member_limit');
  });

  it('answers 404 for a missing room and for a missing agent', async () => {
    expect((await h.call('GET', `/v1/rooms/${MISSING}`, 'a')).status).toBe(HTTP_NOT_FOUND);
    const patch = { title: 'x', expected_version: 1 };
    expect((await h.call('PATCH', `/v1/rooms/${MISSING}`, 'a', patch)).status).toBe(HTTP_NOT_FOUND);
    const room = await create();
    const put = await h.call('PUT', `/v1/rooms/${room.id}/members/${MISSING}`, 'a', {
      wake: 'all',
    });
    expect(put.status).toBe(HTTP_NOT_FOUND);
    const bad = await h.call('POST', '/v1/rooms', 'a', { title: 't', agent_ids: [MISSING] });
    expect(bad.status).toBe(HTTP_NOT_FOUND);
  });

  it("hides A's rooms and agents from B on every route", async () => {
    const mine = await create({ title: 'private', lead_agent_id: h.agentA });
    const path = `/v1/rooms/${mine.id}`;
    expect((await h.call('GET', path, 'b')).status).toBe(HTTP_NOT_FOUND);
    const patch = await h.call('PATCH', path, 'b', { title: 'stolen', expected_version: 1 });
    expect(patch.status).toBe(HTTP_NOT_FOUND);
    const put = await h.call('PUT', `${path}/members/${h.agentB}`, 'b', { wake: 'all' });
    expect(put.status).toBe(HTTP_NOT_FOUND);
    expect((await h.call('DELETE', `${path}/members/${h.agentA}`, 'b')).status).toBe(
      HTTP_NOT_FOUND,
    );
    // B cannot put A's agent into B's own room, or create a room around it.
    const own = await h.call('POST', '/v1/rooms', 'b', { title: 'mine', agent_ids: [h.agentB] });
    const ownRoom = (await own.json()) as RoomJson;
    const steal = await h.call('PUT', `/v1/rooms/${ownRoom.id}/members/${h.agentA}`, 'b', {
      wake: 'all',
    });
    expect(steal.status).toBe(HTTP_NOT_FOUND);
    const around = await h.call('POST', '/v1/rooms', 'b', { title: 'x', agent_ids: [h.agentA] });
    expect(around.status).toBe(HTTP_NOT_FOUND);
    const bList = await h.call('GET', '/v1/rooms?include_archived=true', 'b');
    const bIds = ((await bList.json()) as { rooms: RoomJson[] }).rooms.map((r) => r.id);
    expect(bIds).not.toContain(mine.id);
    const after = (await (await h.call('GET', path, 'a')).json()) as RoomJson;
    expect(after).toMatchObject({ title: 'private', version: 1 });
    expect(after.members).toHaveLength(2);
  });

  it('serves the room transcript, including agent messages, on the thread events route', async () => {
    const room = await create();
    const sent = await insertAgentMessage(h.admin, {
      userId: h.userA,
      threadId: room.id,
      senderAgentId: h.agentA,
      recipientAgentId: h.agentA2,
      text: 'hello room',
    });
    const res = await h.call('GET', `/v1/threads/${room.id}/events`, 'a');
    expect(res.status).toBe(HTTP_OK);
    const body = (await res.json()) as { events: { id: string; type: string; text?: string }[] };
    const event = body.events.find((e) => e.id === sent.eventId);
    expect(event).toMatchObject({ type: 'agent_message', text: 'hello room' });
    const other = await h.call('GET', `/v1/threads/${room.id}/events`, 'b');
    expect(((await other.json()) as { events: unknown[] }).events).toEqual([]);
  });

  it('serves dropped, room.* and task close events of the thread only', async () => {
    const room = await create();
    const other = await create();
    const dropped = await seed(h.userA, 'agent.message.dropped', { threadId: room.id, hop: 1 });
    const noTarget = await seed(h.userA, 'room.no_target', { roomId: room.id, eventId: ulid() });
    const closes = [
      await seed(h.userA, 'task.completed', { taskId: ulid(), threadId: room.id }),
      await seed(h.userA, 'task.failed', { taskId: ulid(), threadId: room.id }),
      await seed(h.userA, 'task.cancelled', { taskId: ulid(), threadId: room.id }),
    ];
    const elsewhere = [
      await seed(h.userA, 'agent.message.dropped', { threadId: other.id }),
      await seed(h.userA, 'room.no_target', { roomId: other.id, eventId: ulid() }),
      await seed(h.userA, 'task.failed', { taskId: ulid(), threadId: other.id }),
    ];
    const res = await h.call('GET', `/v1/threads/${room.id}/events`, 'a');
    const ids = ((await res.json()) as { events: { id: string }[] }).events.map((e) => e.id);
    expect(ids).toEqual([dropped, noTarget, ...closes]);
    for (const id of elsewhere) expect(ids).not.toContain(id);
    const b = await h.call('GET', `/v1/threads/${room.id}/events`, 'b');
    expect(((await b.json()) as { events: unknown[] }).events).toEqual([]);
  });

  it('pages a room back with latest and before to exactly the after walk', async () => {
    const room = await create();
    const message = (eventOnly: boolean): Promise<{ eventId: string }> =>
      insertAgentMessage(h.admin, {
        ...{ userId: h.userA, threadId: room.id, eventOnly, text: 'hi' },
        ...{ senderAgentId: h.agentA, recipientAgentId: h.agentA2 },
      });
    const taskId = ulid();
    await seed(h.userA, 'task.created', { taskId, threadId: room.id }, taskId);
    await seed(h.userA, 'room.created', { room_id: room.id });
    await message(true);
    await message(false);
    await seed(h.userA, 'policy.decision', { outcome: 'block', stage: 'judge' }, taskId);
    await seed(h.userA, 'room.no_target', { roomId: room.id, eventId: ulid() });
    await message(true);
    await message(false);
    await seed(h.userA, 'agent.message.dropped', { threadId: room.id, hop: 1 });
    await seed(h.userA, 'agent.reply', { threadId: room.id, taskId });
    const events = (query: string, user: Caller = 'a') =>
      h.call('GET', `/v1/threads/${room.id}/events?${query}`, user).then(async (res) => {
        expect(res.status).toBe(HTTP_OK);
        return (await res.json()) as {
          events: { id: string }[];
          nextAfter?: string | null;
          prevBefore?: string | null;
          openTasks?: unknown[];
        };
      });
    const forwards = (await events('limit=200')).events.map((e) => e.id);
    const backwards: string[][] = [];
    let cursor = 'latest=true';
    for (;;) {
      const page = await events(`${cursor}&messages=1`);
      backwards.unshift(page.events.map((e) => e.id));
      if (page.prevBefore == null) break;
      cursor = `before=${page.prevBefore}`;
    }
    expect(forwards).toHaveLength(8);
    expect(backwards.flat()).toEqual(forwards);
    const other = await events('latest=true', 'b');
    expect(other).toEqual({ events: [], prevBefore: null, openTasks: [], endedTasks: [] });
  });

  describe('DELETE /v1/rooms/:id (permanent)', () => {
    const archive = async (room: RoomJson): Promise<void> => {
      const res = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
        archived: true,
        expected_version: room.version,
      });
      expect(res.status).toBe(HTTP_OK);
    };

    it('refuses a room that is not archived and keeps it', async () => {
      const room = await create();
      const res = await h.call('DELETE', `/v1/rooms/${room.id}`, 'a');
      expect(res.status).toBe(HTTP_CONFLICT);
      expect(await codeOf(res)).toBe('not_archived');
      expect((await h.call('GET', `/v1/rooms/${room.id}`, 'a')).status).toBe(HTTP_OK);
    });

    it('deletes an archived room with its members and messages, then 404s', async () => {
      const room = await create();
      await insertAgentMessage(h.admin, {
        userId: h.userA,
        threadId: room.id,
        senderAgentId: h.agentA,
        recipientAgentId: h.agentA2,
        text: 'bye',
      });
      await archive(room);
      expect((await h.call('DELETE', `/v1/rooms/${room.id}`, 'a')).status).toBe(HTTP_NO_CONTENT);
      expect((await h.call('GET', `/v1/rooms/${room.id}`, 'a')).status).toBe(HTTP_NOT_FOUND);
      const left = await h.admin.query(
        'SELECT (SELECT count(*) FROM runtime.room_member WHERE room_id = $1) AS members, ' +
          '(SELECT count(*) FROM runtime.agent_message WHERE room_id = $1) AS messages',
        [room.id],
      );
      expect(left.rows[0]).toEqual({ members: '0', messages: '0' });
      const event = await withUserContext(h.admin, h.userA, (c) =>
        c.query('SELECT type FROM event_log.event WHERE type = $1 AND payload->>$2 = $3', [
          'room.deleted',
          'room_id',
          room.id,
        ]),
      );
      expect(event.rows).toHaveLength(1);
      expect((await h.call('DELETE', `/v1/rooms/${room.id}`, 'a')).status).toBe(HTTP_NOT_FOUND);
    });

    it('is 404 for another user’s room and 400 for a malformed id', async () => {
      const room = await create();
      await archive(room);
      expect((await h.call('DELETE', `/v1/rooms/${room.id}`, 'b')).status).toBe(HTTP_NOT_FOUND);
      expect((await h.call('GET', `/v1/rooms/${room.id}`, 'a')).status).toBe(HTTP_OK);
      expect((await h.call('DELETE', '/v1/rooms/nope', 'a')).status).toBe(HTTP_BAD_REQUEST);
    });
  });
});
