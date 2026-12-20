import {
  ROOM_RESERVED_HANDLES,
  capRoomWakes,
  pickRoomTargets,
  roomAddressing,
  splitRoomMentions,
} from '@magnet/api-contract';
import type { RoomAddressing, RoomMention, RoomPick } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, normalizeMentionHyphens } from '@magnet/runtime-contracts';
import type {
  MessageReceivedPayload,
  RoomMentionIgnoredPayload,
  RoomNoTargetPayload,
  RoomWakeCappedPayload,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE } from './config.js';
import { stripQuotedText } from './room-routing-text.js';
import type { RoutingDeps } from './routing.js';

export {
  ROOM_EVERYONE_HANDLES,
  ROOM_EVERYONE_MAX_WAKES,
  ROOM_RESERVED_HANDLES,
} from '@magnet/api-contract';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';
const MAX_HANDLE_LENGTH = 128;

export interface RoomMember {
  agentId: string;
  wake: string;
}

export interface RoomInfo {
  id: string;
  leadAgentId: string | null;
  archived: boolean;
  members: RoomMember[];
}

export interface RoomWakeContext {
  room: RoomInfo;
  eventId: string;
}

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

function ignoredPayloads(
  { room, eventId }: RoomWakeContext,
  ignored: RoomPick['ignored'],
): RoomMentionIgnoredPayload[] {
  return ignored.map(({ handle, agentId }) => ({
    ...{ roomId: room.id, eventId, agentId },
    ...(handle === undefined ? {} : { handle: handle.slice(0, MAX_HANDLE_LENGTH) }),
  }));
}

async function recordEvent(
  c: pg.PoolClient,
  deps: Pick<RoutingDeps, 'newId'>,
  userId: string,
  type: string,
  payload: RoomWakeCappedPayload | RoomMentionIgnoredPayload | RoomNoTargetPayload,
): Promise<void> {
  const params = [deps.newId(), type, JSON.stringify(payload), userId, EVENT_SOURCE, EVENT_TRUST];
  await c.query(INSERT_EVENT, params);
}

function cappedPayload(
  { room, eventId }: RoomWakeContext,
  dropped: string[],
  limit: number,
): RoomWakeCappedPayload | undefined {
  if (dropped.length === 0) return undefined;
  return { roomId: room.id, eventId, limit, droppedAgentIds: dropped };
}

async function resolveHandles(handles: string[], lookup: HandleLookup): Promise<RoomMention[]> {
  return Promise.all(
    handles.map(async (handle) => {
      const agentId = await lookup(handle);
      return agentId === undefined ? { handle } : { handle, agentId };
    }),
  );
}

async function mentionsOf(
  { targetAgentId, handles }: RoomAddressing,
  lookup: HandleLookup,
): Promise<RoomMention[]> {
  if (targetAgentId !== undefined) return [{ agentId: targetAgentId }];
  return resolveHandles(handles, lookup);
}

async function recordIgnored(
  c: pg.PoolClient,
  who: { deps: Pick<RoutingDeps, 'newId'>; userId: string },
  ignored: RoomMentionIgnoredPayload[],
): Promise<void> {
  for (const body of ignored) {
    const type = EVENT_TYPES.roomMentionIgnored;
    const key = body.handle ?? body.agentId ?? '';
    const seen = await c.query(SELECT_IGNORED_SEEN, [type, body.eventId, key]);
    if (seen.rows.length === 0) await recordEvent(c, who.deps, who.userId, type, body);
  }
}

interface RoomEvents {
  ignored: RoomMentionIgnoredPayload[];
  capped?: RoomWakeCappedPayload | undefined;
  noTarget?: RoomNoTargetPayload | undefined;
}

async function recordRoomEvents(
  deps: RoutingDeps,
  userId: string,
  events: RoomEvents,
): Promise<void> {
  const { ignored, capped, noTarget } = events;
  const eventId = capped?.eventId ?? noTarget?.eventId ?? ignored[0]?.eventId;
  if (eventId === undefined) return;
  await withUserContext(deps.pool, userId, async (c) => {
    await c.query(LOCK_ROOM_EVENTS, [`room-events:${eventId}`]);
    await recordIgnored(c, { deps, userId }, ignored);
    const once = [
      [EVENT_TYPES.roomWakeCapped, capped],
      [EVENT_TYPES.roomNoTarget, noTarget],
    ] as const;
    for (const [type, body] of once) {
      const seen = body && (await c.query(SELECT_CAPPED_SEEN, [type, body.eventId]));
      if (body && seen?.rows.length === 0) await recordEvent(c, deps, userId, type, body);
    }
  });
}

export interface RoomTargets {
  targets: string[];
  alsoNamed: string[];
}

export interface RoomResolution extends RoomTargets {
  declined: boolean;
}

export async function resolveRoomTargets(
  deps: RoutingDeps,
  userId: string,
  payload: MessageReceivedPayload,
  ctx: RoomWakeContext,
  lookup: HandleLookup,
): Promise<RoomResolution> {
  const { room, eventId } = ctx;
  const none: RoomResolution = { targets: [], alsoNamed: [], declined: false };
  if (room.archived) return none;
  const addressing = roomAddressing(payload);
  if (addressing.silent) return none;
  const mentions = await mentionsOf(addressing, lookup);
  const maxWakes = deps.roomMaxWakes ?? DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE;
  const pick = pickRoomTargets(room, addressing, mentions, maxWakes);
  const ignored = ignoredPayloads(ctx, pick.ignored);
  const capped = cappedPayload(ctx, pick.dropped, pick.limit);
  const noTarget = pick.targets.length === 0 ? { roomId: room.id, eventId } : undefined;
  await recordRoomEvents(deps, userId, { ignored, capped, noTarget });
  return { targets: pick.targets, alsoNamed: pick.alsoNamed, declined: ignored.length > 0 };
}

const REPLY_MENTION_PATTERN = /(?<![\w@.])@([a-z0-9-]+)/gi;
const MAX_REPLY_MENTIONS = 10;

export interface RoomReply {
  senderAgentId: string;
  text: string;
}

export async function resolveReplyTargets(
  deps: RoutingDeps,
  userId: string,
  reply: RoomReply,
  ctx: RoomWakeContext,
  lookup: HandleLookup,
): Promise<string[]> {
  const plain = normalizeMentionHyphens(stripQuotedText(reply.text));
  const found = [...plain.matchAll(REPLY_MENTION_PATTERN)].map((m) => (m[1] ?? '').toLowerCase());
  const handles = [...new Set(found)].slice(0, MAX_REPLY_MENTIONS);
  const named = handles.filter((h) => !ROOM_RESERVED_HANDLES.has(h));
  if (ctx.room.archived || named.length === 0) return [];
  const mentions = await resolveHandles(named, lookup);
  const { mentioned, ignored: others } = splitRoomMentions(ctx.room, mentions);
  const candidates = mentioned.filter((id) => id !== reply.senderAgentId);
  const limit = deps.roomMaxWakes ?? DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE;
  const { woken, dropped } = capRoomWakes(candidates, limit);
  const capped = cappedPayload(ctx, dropped, limit);
  await recordRoomEvents(deps, userId, { ignored: ignoredPayloads(ctx, others), capped });
  return woken;
}
