import { ROOM_MAX_AGENTS } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { zod3MaxItems } from './errors.js';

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
