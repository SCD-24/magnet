/**
 * The room lead rule over real Postgres RLS: a room with 2 or more agents gets a lead at creation,
 * keeps it on PATCH, gets one when an added member makes a leadless room reach 2 agents, and
 * passes it to the earliest-joined remaining member when the lead leaves.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it. It runs in
 * the DB CI job.
 */
import { withUserContext } from '@magnet/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startRoomsHarness } from './rooms-harness.js';
import type { RoomsHarness } from './rooms-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_CONFLICT = 409;

interface RoomJson {
  id: string;
  lead_agent_id: string | null;
  version: number;
}

describe.skipIf(databaseUrl === undefined)('room lead (requires DATABASE_URL)', () => {
  /** A's default agent names no agent, so no member is the default. */
  let h: RoomsHarness;
  /** A's default agent is agentA2. */
  let d: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
    d = await startRoomsHarness(databaseUrl ?? '', { defaultIsAgentA2: true });
  });
  afterAll(async () => {
    await Promise.all([h.close(), d.close()]);
  });

  const create = async (on: RoomsHarness, body: Record<string, unknown>): Promise<RoomJson> => {
    const res = await on.call('POST', '/v1/rooms', 'a', { title: 'Team', ...body });
    expect(res.status).toBe(HTTP_CREATED);
    return (await res.json()) as RoomJson;
  };
  const get = async (on: RoomsHarness, id: string): Promise<RoomJson> =>
    (await (await on.call('GET', `/v1/rooms/${id}`, 'a')).json()) as RoomJson;
  /** A 2+ agent room without a lead, as rooms made before the lead rule were (legacy). */
  const legacyLeadless = async (on: RoomsHarness, agentIds: string[]): Promise<RoomJson> => {
    const room = await create(on, { agent_ids: agentIds });
    await withUserContext(on.admin, on.userA, (c) =>
      c.query('UPDATE runtime.room SET lead_agent_id = NULL WHERE id = $1', [room.id]),
    );
    return get(on, room.id);
  };

  it('defaults the lead of a 2+ agent room to the default agent, else the first agent', async () => {
    const first = await create(h, { agent_ids: [h.agentA2, h.agentA] });
    expect(first.lead_agent_id).toBe(h.agentA2);
    const dflt = await create(d, { agent_ids: [d.agentA, d.agentA2] });
    expect(dflt.lead_agent_id).toBe(d.agentA2);
    const asked = await create(d, { agent_ids: [d.agentA, d.agentA2], lead_agent_id: d.agentA });
    expect(asked.lead_agent_id).toBe(d.agentA);
    const nullLead = await create(d, { agent_ids: [d.agentA, d.agentA2], lead_agent_id: null });
    expect(nullLead.lead_agent_id).toBe(d.agentA2);
  });

  it('leaves a 1-agent room without a lead unless one is asked for', async () => {
    expect((await create(d, { agent_ids: [d.agentA2] })).lead_agent_id).toBeNull();
    const asked = await create(d, { agent_ids: [d.agentA2], lead_agent_id: d.agentA2 });
    expect(asked.lead_agent_id).toBe(d.agentA2);
  });

  it('refuses clearing the lead of a 2+ agent room with 409 lead_required', async () => {
    const room = await create(h, { agent_ids: [h.agentA, h.agentA2] });
    const res = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
      lead_agent_id: null,
      expected_version: room.version,
    });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(((await res.json()) as { code: string }).code).toBe('lead_required');
    expect(await get(h, room.id)).toMatchObject({ lead_agent_id: h.agentA, version: 1 });
  });

  it('lets a 1-agent room clear its lead', async () => {
    const room = await create(h, { agent_ids: [h.agentA], lead_agent_id: h.agentA });
    const res = await h.call('PATCH', `/v1/rooms/${room.id}`, 'a', {
      lead_agent_id: null,
      expected_version: room.version,
    });
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toMatchObject({ lead_agent_id: null, version: 2 });
  });

  it('sets the lead when an added agent makes a leadless room reach 2 agents', async () => {
    const solo = await create(h, { agent_ids: [h.agentA] });
    const add = await h.call('PUT', `/v1/rooms/${solo.id}/members/${h.agentA2}`, 'a', {
      wake: 'mention',
    });
    expect(add.status).toBe(HTTP_CREATED);
    expect(await get(h, solo.id)).toMatchObject({ lead_agent_id: h.agentA, version: 2 });

    const joins = await create(d, { agent_ids: [d.agentA] });
    await d.call('PUT', `/v1/rooms/${joins.id}/members/${d.agentA2}`, 'a', { wake: 'mention' });
    expect(await get(d, joins.id)).toMatchObject({ lead_agent_id: d.agentA2, version: 2 });
  });

  it('keeps an existing lead when a member joins, and fills a legacy leadless room', async () => {
    const led = await create(h, { agent_ids: [h.agentA], lead_agent_id: h.agentA });
    await h.call('PUT', `/v1/rooms/${led.id}/members/${h.agentA2}`, 'a', { wake: 'all' });
    expect(await get(h, led.id)).toMatchObject({ lead_agent_id: h.agentA, version: 1 });

    const legacy = await legacyLeadless(h, [h.agentA2, h.agentA]);
    expect(legacy.lead_agent_id).toBeNull();
    const third = await h.newAgent('a');
    await h.call('PUT', `/v1/rooms/${legacy.id}/members/${third}`, 'a', { wake: 'all' });
    const filled = await get(h, legacy.id);
    expect(filled.version).toBe(legacy.version + 1);
    // The two founders joined together; the tie on joined_at breaks on agent id.
    expect(filled.lead_agent_id).toBe([h.agentA, h.agentA2].sort()[0]);
  });

  describe('when a member leaves', () => {
    const leave = (roomId: string, agentId: string): Promise<Response> =>
      h.call('DELETE', `/v1/rooms/${roomId}/members/${agentId}`, 'a');
    const leadEvents = async (roomId: string): Promise<unknown[]> => {
      const r = await withUserContext(h.admin, h.userA, (c) =>
        c.query<{ payload: unknown }>(
          `SELECT payload FROM event_log.event
           WHERE type = 'room.lead_changed' AND payload->>'roomId' = $1`,
          [roomId],
        ),
      );
      return r.rows.map((row) => row.payload);
    };

    it('promotes the earliest-joined remaining member when the lead leaves', async () => {
      const room = await create(h, { agent_ids: [h.agentA2], lead_agent_id: h.agentA2 });
      await h.call('PUT', `/v1/rooms/${room.id}/members/${h.agentA}`, 'a', { wake: 'all' });
      const third = await h.newAgent('a');
      await h.call('PUT', `/v1/rooms/${room.id}/members/${third}`, 'a', { wake: 'all' });

      expect((await leave(room.id, h.agentA2)).status).toBe(HTTP_NO_CONTENT);
      expect(await get(h, room.id)).toMatchObject({ lead_agent_id: h.agentA, version: 2 });
      expect(await leadEvents(room.id)).toEqual([
        {
          roomId: room.id,
          leadAgentId: h.agentA,
          previousLeadAgentId: h.agentA2,
          reason: 'member_removed',
        },
      ]);
    });

    it('clears the lead without an event when the last member leaves', async () => {
      const room = await create(h, { agent_ids: [h.agentA], lead_agent_id: h.agentA });
      expect((await leave(room.id, h.agentA)).status).toBe(HTTP_NO_CONTENT);
      expect(await get(h, room.id)).toMatchObject({ lead_agent_id: null, version: 2 });
      expect(await leadEvents(room.id)).toEqual([]);
    });

    it('keeps the lead and emits no event when another member leaves', async () => {
      const room = await create(h, { agent_ids: [h.agentA, h.agentA2], lead_agent_id: h.agentA });
      expect((await leave(room.id, h.agentA2)).status).toBe(HTTP_NO_CONTENT);
      expect(await get(h, room.id)).toMatchObject({ lead_agent_id: h.agentA, version: 1 });
      expect(await leadEvents(room.id)).toEqual([]);
    });
  });
});
