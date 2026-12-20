import { ROOM_MAX_AGENTS, normalizeMentionHyphens } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { zod3MaxItems } from './errors.js';
import { BROADCAST_HANDLES } from './reserved-handles.js';
import type { BroadcastHandle } from './reserved-handles.js';

export const ROOM_TITLE_MAX = 80;

const id = z.string().min(1);
const title = z.string().min(1).max(ROOM_TITLE_MAX);

export const RoomWake = z.enum(['mention', 'all']);
export type RoomWake = z.infer<typeof RoomWake>;

export const Room = z.object({
  id,
  title,
  lead_agent_id: id.nullable(),
  archived_at: z.string().min(1).nullable(),
  version: z.number().int().min(1),
  created_at: z.string().min(1),
});
export type Room = z.infer<typeof Room>;

export const RoomMember = z.object({
  room_id: id,
  agent_id: id,
  wake: RoomWake,
  joined_at: z.string().min(1),
});
export type RoomMember = z.infer<typeof RoomMember>;

export const CreateRoom = z
  .object({
    title,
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
export type CreateRoom = z.infer<typeof CreateRoom>;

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
export type UpdateRoom = z.infer<typeof UpdateRoom>;

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ulidId = z.string().regex(ULID_PATTERN, 'must be a ULID');

export const ResumeRoomPauseParams = z.object({ roomId: ulidId, correlationId: ulidId }).strict();
export type ResumeRoomPauseParams = z.infer<typeof ResumeRoomPauseParams>;

export const ResumeRoomPauseResult = z.object({
  resumedAgentIds: z.array(id),
  skippedAgentIds: z.array(id),
  alreadyResumed: z.boolean(),
});
export type ResumeRoomPauseResult = z.infer<typeof ResumeRoomPauseResult>;

export const RoomPause = z.object({ id: ulidId, correlationId: ulidId });
export type RoomPause = z.infer<typeof RoomPause>;

export const CreateRoomPauseResult = z.object({ pause: RoomPause, alreadyPaused: z.boolean() });
export type CreateRoomPauseResult = z.infer<typeof CreateRoomPauseResult>;

export const RoomDetail = Room.extend({
  members: z.array(RoomMember),
  active_pause: RoomPause.nullish(),
});
export type RoomDetail = z.infer<typeof RoomDetail>;

export const DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE = 3;

export const MAX_MENTIONS = 10;
const MENTION_PATTERN = /@([a-z0-9-]+)/g;

export function extractMentions(text: string): string[] {
  const found = [...normalizeMentionHyphens(text).matchAll(MENTION_PATTERN)].map(
    (m) => m[1] as string,
  );
  return [...new Set(found)].slice(0, MAX_MENTIONS);
}

const HERE: BroadcastHandle = 'here';
export const ROOM_RESERVED_HANDLES: ReadonlySet<string> = new Set(BROADCAST_HANDLES);
export const ROOM_EVERYONE_HANDLES: ReadonlySet<string> = new Set(
  BROADCAST_HANDLES.filter((h) => h !== HERE),
);
export const ROOM_EVERYONE_MAX_WAKES = 8;

export interface RoomRoutingTarget {
  leadAgentId: string | null;
  archived: boolean;
  members: readonly { agentId: string; wake: string }[];
}

export interface RoomMessageAddress {
  mentions: readonly string[];
  targetAgentId?: string | undefined;
  side?: boolean | undefined;
}

export interface RoomMention {
  handle?: string;
  agentId?: string;
}

export interface RoomAddressing {
  handles: string[];
  targetAgentId?: string;
  everyone: boolean;
  silent: boolean;
  side: boolean;
}

export interface RoomPick {
  targets: string[];
  alsoNamed: string[];
  ignored: (RoomMention & { agentId: string })[];
  dropped: string[];
  limit: number;
}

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
    if (agentId === undefined) continue;
    ignored.push(handle === undefined ? { agentId } : { agentId, handle });
  }
  return { mentioned, ignored };
}

export function capRoomWakes(
  candidates: readonly string[],
  limit: number,
): { woken: string[]; dropped: string[] } {
  return { woken: candidates.slice(0, limit), dropped: candidates.slice(limit) };
}

function fallbackTargets(room: RoomRoutingTarget, mentionedAnyone: boolean): string[] {
  if (room.leadAgentId !== null) return [room.leadAgentId];
  const members = mentionedAnyone ? room.members.filter((m) => m.wake === 'all') : room.members;
  return members.map((m) => m.agentId);
}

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

function deferredHandles(mentions: readonly RoomMention[], mentioned: string[]): string[] {
  return mentioned.slice(1).flatMap((id) => {
    const handle = mentions.find((m) => m.agentId === id)?.handle;
    return handle === undefined ? [] : [handle];
  });
}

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
