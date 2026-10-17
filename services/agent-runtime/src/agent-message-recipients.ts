import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type {
  AgentMessageToolInput,
  SendAgentMessageInput,
  SendAgentMessageResult,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { rejected } from './agent-message-guard.js';
import { loadRoom } from './room-routing.js';
import type { RoomInfo } from './room-routing.js';

/** Error prefix of a room send addressed to (or sent by) an agent that is not in the room. */
export const NOT_A_MEMBER = 'not_a_member';

/** Registry lookup surface used to resolve handles. */
export interface HandleResolver {
  resolveHandle(req: { userId: string; handle: string }): Promise<{ id: string }>;
}

/** What a planned send writes: one message per target, all in `roomId` when it is set. */
export interface SendPlan {
  /** Recipients with the request id that is their Guard request id and idempotency key. */
  targets: { id: string; requestId: string }[];
  roomId: string | null;
}

/** Handles are stored lower-case without the `@` the model may include. */
function normalizeHandle(raw: string): string {
  return (raw.startsWith('@') ? raw.slice(1) : raw).toLowerCase();
}

/**
 * Recipient id for a handle; undefined when it names no agent of this user.
 * @param agents - registry handle resolution (owner-scoped).
 * @param userId - the sender's owner.
 * @param raw - the handle as the model wrote it.
 */
export async function resolveRecipient(
  agents: HandleResolver,
  userId: string,
  raw: string,
): Promise<string | undefined> {
  try {
    const agent = await agents.resolveHandle({ userId, handle: normalizeHandle(raw) });
    return agent.id;
  } catch (err) {
    if (
      err instanceof ConnectError &&
      (err.code === Code.NotFound || err.code === Code.InvalidArgument)
    ) {
      return undefined;
    }
    throw err;
  }
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_TIME_CHARS = 10;
const ULID_RANDOM_CHARS = 16;
const BITS_PER_CHAR = 5;
const BYTE_BITS = 8;
const CHAR_MASK = 31;

/** Crockford base32 of the first 80 bits of `bytes`: the 16 random characters of a ULID. */
function randomPart(bytes: Uint8Array): string {
  let acc = 0;
  let bits = 0;
  let out = '';
  for (const byte of bytes) {
    acc = (acc << BYTE_BITS) | byte;
    bits += BYTE_BITS;
    while (bits >= BITS_PER_CHAR && out.length < ULID_RANDOM_CHARS) {
      bits -= BITS_PER_CHAR;
      out += CROCKFORD[(acc >> bits) & CHAR_MASK];
    }
    acc &= (1 << bits) - 1;
  }
  return out;
}

/**
 * The request id of one recipient of a room send: the parent's timestamp with a random part
 * derived from the parent and the recipient, so a retry or an approval resume reproduces it and
 * each recipient has its own Guard decision and idempotency key.
 * @param parent - the send's request id (a ULID).
 * @param recipientId - the recipient agent id.
 */
export function deriveRequestId(parent: string, recipientId: string): string {
  const digest = createHash('sha256')
    .update(`magnet/room-fanout/v1\0${parent}\0${recipientId}`)
    .digest();
  return parent.slice(0, ULID_TIME_CHARS) + randomPart(digest);
}

/** The direct plan: one recipient, the send's own request id; or why it is refused. */
export async function planDirect(
  agents: HandleResolver,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
): Promise<SendPlan | SendAgentMessageResult> {
  const recipientId = await resolveRecipient(agents, input.userId, msg.recipient ?? '');
  if (recipientId === undefined) return rejected('unknown recipient agent');
  if (recipientId === input.senderAgentId) return rejected('cannot send a message to yourself');
  return { targets: [{ id: recipientId, requestId: input.requestId }], roomId: null };
}

// The thread of a task is the thread of the event that started it (message.received or
// agent.message), and a room IS a thread.
const SELECT_TASK_THREAD = `SELECT e.payload->>'threadId' AS thread_id
  FROM runtime.task t JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.id = $1 AND t.owner_agent_id = $2`;

/** The room the sender's task runs in; a rejection when the task is unknown or not in a room. */
async function roomOfTask(
  pool: pg.Pool,
  input: SendAgentMessageInput,
): Promise<RoomInfo | SendAgentMessageResult> {
  const threadId = await withUserContext(pool, input.userId, async (c) => {
    const res = await c.query<{ thread_id: string | null }>(SELECT_TASK_THREAD, [
      ...[input.taskId, input.senderAgentId],
    ]);
    return res.rows[0]?.thread_id ?? undefined;
  });
  if (threadId === undefined) return rejected('unknown task or in_reply_to message');
  const room = await loadRoom({ pool }, input.userId, threadId);
  if (room === undefined) return rejected('this task is not running in a room');
  return room.archived ? rejected('the room is archived') : room;
}

/** Resolve the `to` handles to distinct agent ids; a rejection for an unknown handle or self. */
async function resolveTo(
  agents: HandleResolver,
  input: SendAgentMessageInput,
  handles: string[],
): Promise<string[] | SendAgentMessageResult> {
  const ids: string[] = [];
  for (const handle of handles) {
    const id = await resolveRecipient(agents, input.userId, handle);
    if (id === undefined) return rejected(`unknown recipient agent: ${handle}`);
    if (id === input.senderAgentId) return rejected('cannot send a message to yourself');
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * The room plan: one target per addressed agent, all of which (and the sender) must be members
 * of the room the sender's task runs in; or why the send is refused.
 * @param deps - pool and handle resolution.
 * @param input - the send.
 * @param msg - the parsed tool input (`room: true`, `to`).
 */
export async function planRoom(
  deps: { pool: pg.Pool; agents: HandleResolver },
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
): Promise<SendPlan | SendAgentMessageResult> {
  const room = await roomOfTask(deps.pool, input);
  if ('status' in room) return room;
  const members = new Set(room.members.map((m) => m.agentId));
  if (!members.has(input.senderAgentId)) {
    return rejected(`${NOT_A_MEMBER}: the sender is not a member of this room`);
  }
  const ids = await resolveTo(deps.agents, input, msg.to ?? []);
  if ('status' in ids) return ids;
  const outsider = ids.find((id) => !members.has(id));
  if (outsider !== undefined) {
    return rejected(`${NOT_A_MEMBER}: agent ${outsider} is not a member of this room`);
  }
  const targets = ids.map((id) => ({ id, requestId: deriveRequestId(input.requestId, id) }));
  return { targets, roomId: room.id };
}
