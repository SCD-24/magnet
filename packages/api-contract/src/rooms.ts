import { ROOM_MAX_AGENTS, normalizeMentionHyphens } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { zod3MaxItems } from './errors.js';
import { BROADCAST_HANDLES } from './reserved-handles.js';
import type { BroadcastHandle } from './reserved-handles.js';

/** Maximum room title length (mirrors runtime.room CHECK). */
export const ROOM_TITLE_MAX = 80;

const id = z.string().min(1);
const title = z.string().min(1).max(ROOM_TITLE_MAX);

/** When a room message starts a task for a member: only on a mention, or on every message. */
export const RoomWake = z.enum(['mention', 'all']);
/** Inferred type of {@link RoomWake}. */
export type RoomWake = z.infer<typeof RoomWake>;

/**
 * A room as the Platform API returns it. A room IS a thread: `id` is the `thread_id` of its
 * messages. `lead_agent_id`, when set, is one of the room's members. A room with 2 or more
 * members has a lead; only a 1-member room (or a room made before that rule) may have none.
 */
export const Room = z.object({
  id,
  title,
  lead_agent_id: id.nullable(),
  archived_at: z.string().min(1).nullable(),
  version: z.number().int().min(1),
  created_at: z.string().min(1),
});
/** Inferred type of {@link Room}. */
export type Room = z.infer<typeof Room>;

/** One agent's membership of a room. */
export const RoomMember = z.object({
  room_id: id,
  agent_id: id,
  wake: RoomWake,
  joined_at: z.string().min(1),
});
/** Inferred type of {@link RoomMember}. */
export type RoomMember = z.infer<typeof RoomMember>;

/**
 * Request body to create a room with its initial agent members (1..8, no duplicates). The
 * optional lead must be one of them. Without one, the server picks the lead of a 2+ member room:
 * the caller's default agent when it is a member, else the first of `agent_ids`; a 1-member room
 * gets no lead. Strict.
 */
export const CreateRoom = z
  .object({
    title,
    // Mirrors the runtime.room_member limit trigger.
    agent_ids: z.array(id).min(1).check(zod3MaxItems(ROOM_MAX_AGENTS)),
    lead_agent_id: id.nullish(),
    wake: RoomWake.default('mention'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.agent_ids).size !== value.agent_ids.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['agent_ids'],
        message: 'agent_ids must not contain duplicates',
      });
    }
    if (value.lead_agent_id != null && !value.agent_ids.includes(value.lead_agent_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['lead_agent_id'],
        message: 'lead_agent_id must be one of agent_ids',
      });
    }
  });
/** Inferred (parsed) type of {@link CreateRoom}. */
export type CreateRoom = z.infer<typeof CreateRoom>;

/**
 * Request body to update a room: any subset of the editable fields, with at least one.
 * `archived` archives (true) or unarchives (false) the room; `lead_agent_id: null` clears the
 * lead, which the server refuses (409 `lead_required`) for a room with 2 or more members. Strict.
 */
export const UpdateRoom = z
  .object({
    title: title.optional(),
    lead_agent_id: id.nullable().optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    error: 'at least one field is required',
  });
/** Inferred type of {@link UpdateRoom}. */
export type UpdateRoom = z.infer<typeof UpdateRoom>;

/** Crockford base32 ULID; the first char is 0-7 because a ULID is 128 bits. */
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ulidId = z.string().regex(ULID_PATTERN, 'must be a ULID');

/** Path parameters of `POST /v1/rooms/{roomId}/pauses/{correlationId}/resume`. */
export const ResumeRoomPauseParams = z.object({ roomId: ulidId, correlationId: ulidId }).strict();
/** Inferred type of {@link ResumeRoomPauseParams}. */
export type ResumeRoomPauseParams = z.infer<typeof ResumeRoomPauseParams>;

/**
 * Response of resuming a room pause. `resumedAgentIds` are the held agents still in the room;
 * `skippedAgentIds` left it. A repeat call returns both empty with `alreadyResumed` true.
 */
export const ResumeRoomPauseResult = z.object({
  resumedAgentIds: z.array(id),
  skippedAgentIds: z.array(id),
  alreadyResumed: z.boolean(),
});
/** Inferred type of {@link ResumeRoomPauseResult}. */
export type ResumeRoomPauseResult = z.infer<typeof ResumeRoomPauseResult>;

/**
 * A user's pause of a room: `id` is the room.paused event, and `correlationId` (that same id) is
 * what the resume route takes.
 */
export const RoomPause = z.object({ id: ulidId, correlationId: ulidId });
/** Inferred type of {@link RoomPause}. */
export type RoomPause = z.infer<typeof RoomPause>;

/**
 * Response of `POST /v1/rooms/{roomId}/pauses`. A repeat call on a paused room returns the active
 * pause with `alreadyPaused` true.
 */
export const CreateRoomPauseResult = z.object({ pause: RoomPause, alreadyPaused: z.boolean() });
/** Inferred type of {@link CreateRoomPauseResult}. */
export type CreateRoomPauseResult = z.infer<typeof CreateRoomPauseResult>;

/** A room with its members. `active_pause` is the user pause in force; absent or null means none. */
export const RoomDetail = Room.extend({
  members: z.array(RoomMember),
  active_pause: RoomPause.nullish(),
});
/** Inferred type of {@link RoomDetail}. */
export type RoomDetail = z.infer<typeof RoomDetail>;

/**
 * Default most members one room message wakes. A server may override it
 * (ROOM_MAX_WAKES_PER_MESSAGE), which clients cannot see.
 */
export const DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE = 3;

/** Maximum number of mentions recorded per message. */
export const MAX_MENTIONS = 10;
const MENTION_PATTERN = /@([a-z0-9-]+)/g;

/**
 * Extract unique @mentions from text.
 * @param text - trimmed message text.
 * @returns up to MAX_MENTIONS distinct mention names.
 */
export function extractMentions(text: string): string[] {
  const found = [...normalizeMentionHyphens(text).matchAll(MENTION_PATTERN)].map(
    (m) => m[1] as string,
  );
  return [...new Set(found)].slice(0, MAX_MENTIONS);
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

/** What the target rule needs to know about a room. */
export interface RoomRoutingTarget {
  leadAgentId: string | null;
  archived: boolean;
  members: readonly { agentId: string; wake: string }[];
}

/** What the target rule needs to know about a user's message. */
export interface RoomMessageAddress {
  mentions: readonly string[];
  targetAgentId?: string | undefined;
  side?: boolean | undefined;
}

/** A mention after handle lookup: no `agentId` when the handle names no agent. */
export interface RoomMention {
  handle?: string;
  agentId?: string;
}

/** How a message addresses a room, before its handles are looked up. */
export interface RoomAddressing {
  /** Distinct non-reserved handles the caller must look up. */
  handles: string[];
  /** Set when the message targets one agent: it is then the only mention. */
  targetAgentId?: string;
  everyone: boolean;
  /** Only reserved handles that wake nobody (@here): no targets and nothing to record. */
  silent: boolean;
  side: boolean;
}

/** Who a message wakes. */
export interface RoomPick {
  targets: string[];
  /** Handles of the members named after the first one, who are not woken. */
  alsoNamed: string[];
  /** Mentions of real agents that are not members. */
  ignored: (RoomMention & { agentId: string })[];
  /** Members left out by the cap, and the cap that applied. */
  dropped: string[];
  limit: number;
}

/**
 * Read how a message addresses a room. A side question addresses only the one agent it names
 * (targetAgentId, else its single mention), never everyone.
 * @param message - the message's mentions (without `@`), target agent and side flag.
 * @returns the handles to look up and the broadcast flags.
 */
export function roomAddressing(message: RoomMessageAddress): RoomAddressing {
  const { targetAgentId } = message;
  const side = message.side === true;
  const all = [...new Set(message.mentions)];
  const base = { handles: [], everyone: false, silent: false, side };
  if (targetAgentId !== undefined) return { ...base, targetAgentId };
  if (side && all.length !== 1) return base;
  const handles = all.filter((h) => !ROOM_RESERVED_HANDLES.has(h.toLowerCase()));
  const everyone = !side && all.some((h) => ROOM_EVERYONE_HANDLES.has(h.toLowerCase()));
  const silent = !side && handles.length === 0 && all.length > 0 && !everyone;
  return { handles, everyone, silent, side };
}

/**
 * Split mentions into member agent ids (deduplicated, in order) and ignored non-members.
 * @param room - the room.
 * @param mentions - looked-up mentions, in text order.
 * @returns the named members and the mentions of real agents that are not members.
 */
export function splitRoomMentions(
  room: Pick<RoomRoutingTarget, 'members'>,
  mentions: readonly RoomMention[],
): { mentioned: string[]; ignored: RoomPick['ignored'] } {
  const memberIds = new Set(room.members.map((m) => m.agentId));
  const mentioned: string[] = [];
  const ignored: RoomPick['ignored'] = [];
  for (const { handle, agentId } of mentions) {
    if (agentId !== undefined && memberIds.has(agentId)) {
      if (!mentioned.includes(agentId)) mentioned.push(agentId);
      continue;
    }
    // A handle that names no agent (a literal "@mention" in prose, a typo) is not a mention of
    // anyone: only a real agent that is not in this room (never joined, or removed) is recorded.
    if (agentId === undefined) continue;
    ignored.push(handle === undefined ? { agentId } : { agentId, handle });
  }
  return { mentioned, ignored };
}

/**
 * Apply the wake cap.
 * @param candidates - agents that would wake, in order.
 * @param limit - most agents to wake.
 * @returns who wakes and who the cap drops.
 */
export function capRoomWakes(
  candidates: readonly string[],
  limit: number,
): { woken: string[]; dropped: string[] } {
  return { woken: candidates.slice(0, limit), dropped: candidates.slice(limit) };
}

/**
 * With nobody resolved to a member: the lead, else (a room without a lead has no one to defer
 * to) every member when nothing was mentioned at all, or only the members that wake on all
 * messages when the mentions named no member.
 */
function fallbackTargets(room: RoomRoutingTarget, mentionedAnyone: boolean): string[] {
  if (room.leadAgentId !== null) return [room.leadAgentId];
  const members = mentionedAnyone ? room.members.filter((m) => m.wake === 'all') : room.members;
  return members.map((m) => m.agentId);
}

/** Who a message wakes, before the cap, and the cap that applies. */
function pickCandidates(
  room: RoomRoutingTarget,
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
function deferredHandles(mentions: readonly RoomMention[], mentioned: string[]): string[] {
  return mentioned.slice(1).flatMap((id) => {
    const handle = mentions.find((m) => m.agentId === id)?.handle;
    return handle === undefined ? [] : [handle];
  });
}

/**
 * The room target rule. @here and an archived room wake nobody. A side question wakes only the
 * member it names, with no fallback. @everyone / @all wakes every member, at most
 * ROOM_EVERYONE_MAX_WAKES. Otherwise the first-named member wakes (non-members are ignored); with
 * none, the lead, or without a lead the fallback members, at most `maxWakes`.
 * @param room - the room.
 * @param addressing - result of {@link roomAddressing}.
 * @param mentions - the looked-up mentions (or the target agent), in text order.
 * @param maxWakes - cap on wakes for a message that does not address everyone.
 * @returns who wakes, who was named but not woken, ignored and capped agents.
 */
export function pickRoomTargets(
  room: RoomRoutingTarget,
  addressing: Pick<RoomAddressing, 'everyone' | 'silent' | 'side'>,
  mentions: readonly RoomMention[],
  maxWakes: number,
): RoomPick {
  const none = { targets: [], alsoNamed: [], ignored: [], dropped: [], limit: maxWakes };
  if (room.archived || addressing.silent) return none;
  const { everyone, side } = addressing;
  const { mentioned, ignored } = splitRoomMentions(room, mentions);
  if (side) return { ...none, targets: mentioned, ignored };
  const mentionedAnyone = mentions.length > 0;
  const addressed = { mentioned, everyone, mentionedAnyone };
  const { candidates, limit } = pickCandidates(room, addressed, maxWakes);
  const { woken, dropped } = capRoomWakes(candidates, limit);
  const alsoNamed = everyone ? [] : deferredHandles(mentions, mentioned);
  return { targets: woken, alsoNamed, ignored, dropped, limit };
}
