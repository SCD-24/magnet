/**
 * The `post` action of the `rooms` tool: a member agent writes one message into a room from a solo
 * turn. Membership, the cap and the retry check run as `agent_worker_rooms`; the turn and the event
 * are inserted as `agent_worker_writer`, like a step's own reply. The event is a normal agent.reply
 * in the room's thread, so the room router applies mentions, hop limits, wake caps and the Guard;
 * `via` keeps it from being read as the task's answer. Its history turn has no task_id, because
 * (task_id, role) identifies the task's own reply (findAgentTurn).
 */
import { ROOMS_POST_MAX_CHARS } from '@magnet/api-contract';
import { AGENT_REPLY_VIA_ROOM_POST, EVENT_TYPES, originField } from '@magnet/runtime-contracts';
import type { AgentReplyPayload, OriginEntry } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { encodeTime } from 'ulid';
import { EVENT_SOURCE, EVENT_TRUST } from '../activities/step-events.js';
import type { RoomsCall, RoomsOutcome } from './executor.js';
import { ROOMS_NOT_FOUND_TEXT, roomsQueries, ULID } from './queries.js';

/** Characters of a ULID's time part; the rest of an id is its random part. */
const ULID_TIME_CHARS = 10;

/** Tool error for a post from a turn that runs in a room. */
export const ROOMS_POST_SOLO_ONLY_TEXT = 'not_available: posting is only available in a solo chat';
const BAD_TEXT_TEXT = `invalid: text must be 1 to ${ROOMS_POST_MAX_CHARS} characters`;

const WRITER_ROLE_SQL = 'SET LOCAL ROLE agent_worker_writer';
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const IS_ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const POSTED_SQL = `SELECT id FROM history.interaction_turn
  WHERE user_id = $1 AND thread_id = $2 AND agent_id = $3 AND role = 'agent' AND task_id IS NULL
    AND substr(id, ${ULID_TIME_CHARS + 1}) = $4`;
const COUNT_SQL = 'SELECT event_log.room_post_count($1) AS n';
const INSERT_TURN_SQL = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, taint, origin, taint_complete)
  VALUES ($1, $2, $3, $4, 'agent', $5, $6::text[], $7::jsonb, $8)`;
const INSERT_EVENT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

/** The trusted facts of a post, from step state and the Guard proposal; never from the model. */
export interface RoomPostScope {
  taskId: string;
  /** The thread the turn runs in; a post from a room's thread is refused. */
  threadId: string;
  /** Request id of the Guard proposal: the same on an activity retry and an approval resume. */
  requestId: string;
  /** Guard taint labels of the round; they ride on the event. */
  taint: readonly string[];
  /** Where the round read its content; display only, it rides next to the taint. */
  origin?: readonly OriginEntry[];
  /** Whether the round's labels were computed in enforce, so complete; false when unknown. */
  taintComplete?: boolean;
  maxPerTask: number;
}

const refused = (text: string): RoomsOutcome => ({ ok: false, text });
const posted = (messageId: string, roomId: string): RoomsOutcome => ({
  ok: true,
  result: { posted: true, message_id: messageId, room_id: roomId },
});

/** The text when it is in bounds; code points, as the tool schema's maxLength counts them. */
function textOf(input: Record<string, unknown>): string | undefined {
  const text = input['text'];
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  return [...text].length <= ROOMS_POST_MAX_CHARS ? text : undefined;
}

/** Why this new post may not be written; undefined when it may. */
async function refusalOf(
  c: pg.PoolClient,
  call: RoomsCall,
  scope: RoomPostScope,
  roomId: string,
): Promise<string | undefined> {
  if (!(await roomsQueries.isMember(c, call.userId, call.agentId, roomId))) {
    return ROOMS_NOT_FOUND_TEXT;
  }
  const used = await c.query<{ n: number }>(COUNT_SQL, [scope.taskId]);
  if ((used.rows[0]?.n ?? 0) < scope.maxPerTask) return undefined;
  const who = { taskId: scope.taskId, agentId: call.agentId, limit: scope.maxPerTask };
  call.logger?.warn(who, 'rooms.post_capped');
  return `limit_reached: this task already posted ${scope.maxPerTask} messages to rooms`;
}

/** Write the turn and the event, one transaction with the checks. */
async function write(
  c: pg.PoolClient,
  call: RoomsCall,
  scope: RoomPostScope,
  post: { id: string; roomId: string; text: string },
): Promise<void> {
  const { id, roomId, text } = post;
  const { userId, agentId } = call;
  const { taskId, taint, origin = [], taintComplete = false } = scope;
  const payload: AgentReplyPayload = {
    ...{ taskId, threadId: roomId, agentId, text, via: AGENT_REPLY_VIA_ROOM_POST },
    ...(taint.length === 0 ? {} : { taint: [...taint] }),
    ...originField(origin),
  };
  await c.query(WRITER_ROLE_SQL);
  const provenance = [[...taint], JSON.stringify(origin), taintComplete];
  await c.query(INSERT_TURN_SQL, [id, userId, roomId, agentId, text, ...provenance]);
  const row = [id, agentId, taskId, EVENT_TYPES.agentReply, JSON.stringify(payload), userId];
  await c.query(INSERT_EVENT_SQL, [...row, EVENT_SOURCE, EVENT_TRUST]);
}

/**
 * Post one message. The id of the turn and the event is the current time (subscribers read events
 * by an id cursor, so a hash in the time part would be skipped or move the cursor) with the random
 * part of the request id. A retry finds that random part in the room and returns the first post:
 * it writes nothing and takes no cap slot. A per-task lock orders concurrent attempts, so the count
 * of the task's post events, committed with each post, is the durable cap.
 * @param c - the transaction, in the user's context, as `agent_worker_rooms`.
 * @param call - the validated input and the trusted scope.
 * @returns the message id, or a tool error text.
 */
export async function postToRoom(c: pg.PoolClient, call: RoomsCall): Promise<RoomsOutcome> {
  const scope = call.post;
  if (scope === undefined) return refused(ROOMS_POST_SOLO_ONLY_TEXT);
  const roomId = typeof call.input['room_id'] === 'string' ? call.input['room_id'] : '';
  const text = textOf(call.input);
  if (text === undefined) return refused(BAD_TEXT_TEXT);
  if (!ULID.test(roomId)) return refused(ROOMS_NOT_FOUND_TEXT);
  await c.query(LOCK_SQL, [`room_post:${scope.taskId}`]);
  const inRoom = await c.query(IS_ROOM_SQL, [scope.threadId, call.userId]);
  if (inRoom.rowCount !== 0) return refused(ROOMS_POST_SOLO_ONLY_TEXT);
  const key = scope.requestId.slice(ULID_TIME_CHARS);
  const params = [call.userId, roomId, call.agentId, key];
  const first = await c.query<{ id: string }>(POSTED_SQL, params);
  if (first.rows[0] !== undefined) return posted(first.rows[0].id, roomId);
  const refusal = await refusalOf(c, call, scope, roomId);
  if (refusal !== undefined) return refused(refusal);
  const id = encodeTime(Date.now(), ULID_TIME_CHARS) + key;
  await write(c, call, scope, { id, roomId, text });
  return posted(id, roomId);
}
