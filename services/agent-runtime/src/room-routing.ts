import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type {
  MessageReceivedPayload,
  RoomMentionIgnoredPayload,
  RoomWakeCappedPayload,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE } from './config.js';
import type { RoutingDeps } from './routing.js';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';
const MAX_HANDLE_LENGTH = 128;

/** A room member and when it wakes. */
export interface RoomMember {
  agentId: string;
  wake: string;
}

/** A room as read for routing. */
export interface RoomInfo {
  id: string;
  leadAgentId: string | null;
  archived: boolean;
  members: RoomMember[];
}

/** The room a message.received event was posted to, and that event's id. */
export interface RoomWakeContext {
  room: RoomInfo;
  eventId: string;
}

/** Resolves a mention handle to an agent id; undefined when no such agent exists. */
export type HandleLookup = (handle: string) => Promise<string | undefined>;

const SELECT_ROOM = 'SELECT lead_agent_id, archived_at FROM runtime.room WHERE id = $1';
const SELECT_MEMBERS =
  'SELECT agent_id, wake FROM runtime.room_member WHERE room_id = $1 ORDER BY joined_at, agent_id';

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, $2, $3, now(), $4, $5, $6)`;
const LOCK_ROOM_EVENTS = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const SELECT_CAPPED_SEEN = `SELECT 1 FROM event_log.event
  WHERE type = $1 AND payload->>'eventId' = $2 LIMIT 1`;
const SELECT_IGNORED_SEEN = `SELECT 1 FROM event_log.event
  WHERE type = $1 AND payload->>'eventId' = $2
    AND coalesce(payload->>'handle', payload->>'agentId') = $3 LIMIT 1`;

/**
 * Load the room a thread is, if it is one (a room IS a thread: room.id is the thread id).
 * @param deps - routing dependencies (pool).
 * @param userId - tenant id.
 * @param threadId - the message's thread id.
 * @returns the room with its members, or undefined when the thread is not a room.
 */
export async function loadRoom(
  deps: Pick<RoutingDeps, 'pool'>,
  userId: string,
  threadId: string,
): Promise<RoomInfo | undefined> {
  return withUserContext(deps.pool, userId, async (c) => {
    const room = await c.query<{ lead_agent_id: string | null; archived_at: unknown }>(
      SELECT_ROOM,
      [threadId],
    );
    const row = room.rows[0];
    if (row === undefined) return undefined;
    const members = await c.query<{ agent_id: string; wake: string }>(SELECT_MEMBERS, [threadId]);
    return {
      id: threadId,
      leadAgentId: row.lead_agent_id,
      archived: row.archived_at !== null && row.archived_at !== undefined,
      members: members.rows.map((m) => ({ agentId: m.agent_id, wake: m.wake })),
    };
  });
}

interface Mention {
  handle?: string;
  agentId?: string;
}

async function mentionsOf(
  payload: MessageReceivedPayload,
  lookup: HandleLookup,
): Promise<Mention[]> {
  if (payload.targetAgentId !== undefined) return [{ agentId: payload.targetAgentId }];
  const handles = [...new Set(payload.mentions)];
  return Promise.all(
    handles.map(async (handle) => {
      const agentId = await lookup(handle);
      return agentId === undefined ? { handle } : { handle, agentId };
    }),
  );
}

/** Split mentions into member agent ids (deduplicated, in order) and ignored non-members. */
function splitMentions(
  { room, eventId }: RoomWakeContext,
  mentions: Mention[],
): { mentioned: string[]; ignored: RoomMentionIgnoredPayload[] } {
  const memberIds = new Set(room.members.map((m) => m.agentId));
  const mentioned: string[] = [];
  const ignored: RoomMentionIgnoredPayload[] = [];
  for (const { handle, agentId } of mentions) {
    if (agentId !== undefined && memberIds.has(agentId)) {
      if (!mentioned.includes(agentId)) mentioned.push(agentId);
      continue;
    }
    ignored.push({
      ...{ roomId: room.id, eventId },
      ...(handle === undefined ? {} : { handle: handle.slice(0, MAX_HANDLE_LENGTH) }),
      ...(agentId === undefined ? {} : { agentId }),
    });
  }
  return { mentioned, ignored };
}

/** With nobody mentioned: the lead, else every member that wakes on all messages. */
function fallbackTargets(room: RoomInfo): string[] {
  if (room.leadAgentId !== null) return [room.leadAgentId];
  return room.members.filter((m) => m.wake === 'all').map((m) => m.agentId);
}

async function recordEvent(
  c: pg.PoolClient,
  deps: Pick<RoutingDeps, 'newId'>,
  userId: string,
  type: string,
  payload: RoomWakeCappedPayload | RoomMentionIgnoredPayload,
): Promise<void> {
  const params = [deps.newId(), type, JSON.stringify(payload), userId, EVENT_SOURCE, EVENT_TRUST];
  await c.query(INSERT_EVENT, params);
}

/**
 * Append the room.* events of one message, once each: reprocessing the event writes nothing more.
 * Payloads carry ids and the mentioned handle only, never message text.
 */
async function recordRoomEvents(
  deps: RoutingDeps,
  userId: string,
  ignored: RoomMentionIgnoredPayload[],
  capped: RoomWakeCappedPayload | undefined,
): Promise<void> {
  if (ignored.length === 0 && capped === undefined) return;
  const eventId = capped?.eventId ?? ignored[0]?.eventId ?? '';
  await withUserContext(deps.pool, userId, async (c) => {
    // Serialise per message: concurrent drains of one event would otherwise both pass the
    // seen-check (read committed) and each append the same room.* event.
    await c.query(LOCK_ROOM_EVENTS, [`room-events:${eventId}`]);
    for (const body of ignored) {
      const type = EVENT_TYPES.roomMentionIgnored;
      const key = body.handle ?? body.agentId ?? '';
      const seen = await c.query(SELECT_IGNORED_SEEN, [type, body.eventId, key]);
      if (seen.rows.length === 0) await recordEvent(c, deps, userId, type, body);
    }
    if (capped !== undefined) {
      const type = EVENT_TYPES.roomWakeCapped;
      const seen = await c.query(SELECT_CAPPED_SEEN, [type, capped.eventId]);
      if (seen.rows.length === 0) await recordEvent(c, deps, userId, type, capped);
    }
  });
}

/**
 * Resolve which members of a room a message wakes.
 * Mentioned members wake (mentions of non-members are ignored and recorded as
 * room.mention_ignored). With none mentioned, the lead wakes; with no lead, the members whose
 * wake is 'all'. At most ROOM_MAX_WAKES_PER_MESSAGE wake; the rest are recorded as one
 * room.wake_capped.
 * @param deps - routing dependencies.
 * @param userId - tenant id.
 * @param payload - parsed message.received payload.
 * @param ctx - the room and the id of the message event.
 * @param lookup - handle to agent id resolution.
 * @returns distinct member agent ids to wake, in mention order.
 */
export async function resolveRoomTargets(
  deps: RoutingDeps,
  userId: string,
  payload: MessageReceivedPayload,
  ctx: RoomWakeContext,
  lookup: HandleLookup,
): Promise<string[]> {
  const { room, eventId } = ctx;
  if (room.archived) return [];
  const { mentioned, ignored } = splitMentions(ctx, await mentionsOf(payload, lookup));
  const candidates = mentioned.length > 0 ? mentioned : fallbackTargets(room);
  const limit = deps.roomMaxWakes ?? DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE;
  const woken = candidates.slice(0, limit);
  const dropped = candidates.slice(limit);
  const capped =
    dropped.length === 0
      ? undefined
      : { roomId: room.id, eventId, limit, droppedAgentIds: dropped };
  await recordRoomEvents(deps, userId, ignored, capped);
  return woken;
}
