import { BROADCAST_HANDLES } from '@magnet/api-contract';
import type { BroadcastHandle } from '@magnet/api-contract';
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

const HERE: BroadcastHandle = 'here';
/** Reserved handles: they never resolve to an agent, and no note is recorded for them. */
export const ROOM_RESERVED_HANDLES: ReadonlySet<string> = new Set(BROADCAST_HANDLES);
/** Handles that address every member of a room (users only; an agent's are ignored). */
export const ROOM_EVERYONE_HANDLES: ReadonlySet<string> = new Set(
  BROADCAST_HANDLES.filter((h) => h !== HERE),
);
/** Most members one @everyone wakes: a room has at most 8 agent members. */
export const ROOM_EVERYONE_MAX_WAKES = 8;

/**
 * The agents a message addresses by name, whether it addresses everyone (@everyone, @all), and
 * whether it only used a reserved handle that wakes nobody (@here). The reserved handles never
 * resolve to an agent.
 */
async function mentionsOf(
  payload: MessageReceivedPayload,
  lookup: HandleLookup,
): Promise<{ mentions: Mention[]; everyone: boolean; reservedOnly: boolean }> {
  if (payload.targetAgentId !== undefined) {
    return { mentions: [{ agentId: payload.targetAgentId }], everyone: false, reservedOnly: false };
  }
  const all = [...new Set(payload.mentions)];
  const handles = all.filter((h) => !ROOM_RESERVED_HANDLES.has(h.toLowerCase()));
  const everyone = all.some((h) => ROOM_EVERYONE_HANDLES.has(h.toLowerCase()));
  const mentions = await resolveHandles(handles, lookup);
  return { mentions, everyone, reservedOnly: handles.length === 0 && all.length > 0 && !everyone };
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
    // A handle that names no agent (a literal "@mention" in prose, a typo) is not a mention of
    // anyone: only a real agent that is not in this room (never joined, or removed) is recorded.
    if (agentId === undefined) continue;
    ignored.push({
      ...{ roomId: room.id, eventId, agentId },
      ...(handle === undefined ? {} : { handle: handle.slice(0, MAX_HANDLE_LENGTH) }),
    });
  }
  return { mentioned, ignored };
}

/**
 * With nobody resolved to a member: the lead, else (a room without a lead has no one to defer
 * to) every member when nothing was mentioned at all, or only the members that wake on all
 * messages when the mentions named no member.
 */
function fallbackTargets(room: RoomInfo, mentionedAnyone: boolean): string[] {
  if (room.leadAgentId !== null) return [room.leadAgentId];
  const members = mentionedAnyone ? room.members.filter((m) => m.wake === 'all') : room.members;
  return members.map((m) => m.agentId);
}

/** Who a message wakes, before the cap, and the cap that applies. */
function pickCandidates(
  room: RoomInfo,
  addressed: { mentioned: string[]; everyone: boolean; mentionedAnyone: boolean },
  defaultLimit: number,
): { candidates: string[]; limit: number } {
  if (addressed.everyone) {
    return { candidates: room.members.map((m) => m.agentId), limit: ROOM_EVERYONE_MAX_WAKES };
  }
  const [first] = addressed.mentioned;
  const candidates =
    first === undefined ? fallbackTargets(room, addressed.mentionedAnyone) : [first];
  return { candidates, limit: defaultLimit };
}

/** The handles of the members a message named after the first one, who are not woken. */
function deferredHandles(mentions: Mention[], mentioned: string[], everyone: boolean): string[] {
  if (everyone) return [];
  return mentioned.slice(1).flatMap((id) => {
    const handle = mentions.find((m) => m.agentId === id)?.handle;
    return handle === undefined ? [] : [handle];
  });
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

/** Apply the wake cap: who wakes, and the room.wake_capped payload when some are dropped. */
function capWakes(
  { room, eventId }: RoomWakeContext,
  candidates: string[],
  limit: number,
): { woken: string[]; capped?: RoomWakeCappedPayload } {
  const dropped = candidates.slice(limit);
  const woken = candidates.slice(0, limit);
  if (dropped.length === 0) return { woken };
  return { woken, capped: { roomId: room.id, eventId, limit, droppedAgentIds: dropped } };
}

/** Resolve handles to agents; a handle that names no agent keeps just its handle. */
async function resolveHandles(handles: string[], lookup: HandleLookup): Promise<Mention[]> {
  return Promise.all(
    handles.map(async (handle) => {
      const agentId = await lookup(handle);
      return agentId === undefined ? { handle } : { handle, agentId };
    }),
  );
}

/** Append each room.mention_ignored not yet recorded for its message and mentioned handle. */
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

/** The room.* events one message produced. */
interface RoomEvents {
  ignored: RoomMentionIgnoredPayload[];
  capped?: RoomWakeCappedPayload | undefined;
  noTarget?: RoomNoTargetPayload | undefined;
}

/**
 * Append the room.* events of one message, once each: reprocessing the event writes nothing more.
 * Payloads carry ids and the mentioned handle only, never message text.
 */
async function recordRoomEvents(
  deps: RoutingDeps,
  userId: string,
  events: RoomEvents,
): Promise<void> {
  const { ignored, capped, noTarget } = events;
  const eventId = capped?.eventId ?? noTarget?.eventId ?? ignored[0]?.eventId;
  if (eventId === undefined) return;
  await withUserContext(deps.pool, userId, async (c) => {
    // Serialise per message: concurrent drains of one event would otherwise both pass the
    // seen-check (read committed) and each append the same room.* event.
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

/** The members a room message wakes, and the handles of members it named but did not wake. */
export interface RoomTargets {
  targets: string[];
  alsoNamed: string[];
}

/** Room targets, and whether room rules declined a named real agent (room.mention_ignored). */
export interface RoomResolution extends RoomTargets {
  /** A named agent was not a member: a replay after it joins may still wake it. */
  declined: boolean;
}

/**
 * A side question wakes only the one member it names (targetAgentId, else its single mention):
 * no lead or everyone fallback. Any other message wakes nobody, recorded as room.no_target.
 */
async function resolveSideTarget(
  deps: RoutingDeps,
  userId: string,
  payload: MessageReceivedPayload,
  ctx: RoomWakeContext,
  lookup: HandleLookup,
): Promise<RoomResolution> {
  const single = payload.targetAgentId !== undefined || new Set(payload.mentions).size === 1;
  const named = single ? (await mentionsOf(payload, lookup)).mentions : [];
  const { mentioned, ignored } = splitMentions(ctx, named);
  const noTarget =
    mentioned.length === 0 ? { roomId: ctx.room.id, eventId: ctx.eventId } : undefined;
  await recordRoomEvents(deps, userId, { ignored, noTarget });
  return { targets: mentioned, alsoNamed: [], declined: ignored.length > 0 };
}

/**
 * Resolve which members of a room a message wakes. A side question follows resolveSideTarget;
 * every other message follows the rules below.
 * @here wakes nobody and records nothing. @everyone / @all (users only) wakes every member, at most ROOM_EVERYONE_MAX_WAKES. Otherwise
 * only the first-named member wakes (text order; mentions of real agents that are not members are
 * ignored and recorded as room.mention_ignored, so the first named member wakes); the other named
 * members are not woken and their handles come back as alsoNamed, with no room.wake_capped note.
 * With none mentioned, the lead wakes; with no lead, every member. At most
 * ROOM_MAX_WAKES_PER_MESSAGE of those wake; the rest are recorded as one room.wake_capped. A
 * message that wakes nobody is recorded as room.no_target.
 * @param deps - routing dependencies.
 * @param userId - tenant id.
 * @param payload - parsed message.received payload.
 * @param ctx - the room and the id of the message event.
 * @param lookup - handle to agent id resolution.
 * @returns the member agent ids to wake, and the handles of the named members left unwoken
 *   (empty unless more than one member was named and the message did not address everyone), and
 *   `declined` when a mention of a real non-member agent was ignored.
 */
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
  if (payload.side === true) return resolveSideTarget(deps, userId, payload, ctx, lookup);
  const { mentions, everyone, reservedOnly } = await mentionsOf(payload, lookup);
  if (reservedOnly) return none;
  const { mentioned, ignored } = splitMentions(ctx, mentions);
  const { candidates, limit } = pickCandidates(
    room,
    { mentioned, everyone, mentionedAnyone: mentions.length > 0 },
    deps.roomMaxWakes ?? DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE,
  );
  const { woken, capped } = capWakes(ctx, candidates, limit);
  const noTarget = woken.length === 0 ? { roomId: room.id, eventId } : undefined;
  await recordRoomEvents(deps, userId, { ignored, capped, noTarget });
  const alsoNamed = deferredHandles(mentions, mentioned, everyone);
  return { targets: woken, alsoNamed, declined: ignored.length > 0 };
}

const REPLY_MENTION_PATTERN = /(?<![\w@.])@([a-z0-9-]+)/gi;
const MAX_REPLY_MENTIONS = 10;

/** A room agent's reply, as far as routing its mentions needs. */
export interface RoomReply {
  senderAgentId: string;
  text: string;
}

/**
 * Resolve which members an agent's reply in a room hands the conversation to: the members it
 * @mentions, other than itself. @here, @everyone and @all are for users and are ignored here, as are
 * mentions of real non-member agents (recorded as room.mention_ignored). At most
 * ROOM_MAX_WAKES_PER_MESSAGE wake; the rest are recorded as one room.wake_capped. A mention inside a
 * code fence, an inline code span or a block quote is not a mention.
 * @param deps - routing dependencies.
 * @param userId - tenant id.
 * @param reply - the sender and the reply text.
 * @param ctx - the room and the id of the agent.reply event.
 * @param lookup - handle to agent id resolution.
 * @returns distinct member agent ids to wake, in mention order; empty without mentions.
 */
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
  const { mentioned, ignored } = splitMentions(ctx, await resolveHandles(named, lookup));
  const candidates = mentioned.filter((id) => id !== reply.senderAgentId);
  const limit = deps.roomMaxWakes ?? DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE;
  const { woken, capped } = capWakes(ctx, candidates, limit);
  await recordRoomEvents(deps, userId, { ignored, capped });
  return woken;
}
