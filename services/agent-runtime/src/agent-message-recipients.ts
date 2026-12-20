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

export const NOT_A_MEMBER = 'not_a_member';

export interface HandleResolver {
  resolveHandle(req: { userId: string; handle: string }): Promise<{ id: string }>;
}

export interface SendPlan {
  targets: { id: string; requestId: string }[];
  roomId: string | null;
}

function normalizeHandle(raw: string): string {
  return (raw.startsWith('@') ? raw.slice(1) : raw).toLowerCase();
}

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

export function deriveRequestId(parent: string, recipientId: string): string {
  const digest = createHash('sha256')
    .update(`magnet/room-fanout/v1\0${parent}\0${recipientId}`)
    .digest();
  return parent.slice(0, ULID_TIME_CHARS) + randomPart(digest);
}

export async function planDirect(
  agents: HandleResolver,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
): Promise<SendPlan | SendAgentMessageResult> {
  const recipientId = await resolveRecipient(agents, input.userId, msg.recipient);
  if (recipientId === undefined) return rejected('unknown recipient agent');
  if (recipientId === input.senderAgentId) return rejected('cannot send a message to yourself');
  return { targets: [{ id: recipientId, requestId: input.requestId }], roomId: null };
}

const SELECT_TASK_THREAD = `SELECT e.payload->>'threadId' AS thread_id
  FROM runtime.task t JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.id = $1 AND t.owner_agent_id = $2`;

export const NOT_IN_ROOMS =
  'send_agent_message is not available in rooms; hand off by @mentioning a room member in your reply';

export async function refuseInRoom(
  pool: pg.Pool,
  input: SendAgentMessageInput,
): Promise<SendAgentMessageResult | undefined> {
  const threadId = await withUserContext(pool, input.userId, async (c) => {
    const res = await c.query<{ thread_id: string | null }>(SELECT_TASK_THREAD, [
      ...[input.taskId, input.senderAgentId],
    ]);
    return res.rows[0]?.thread_id ?? undefined;
  });
  if (threadId === undefined) return undefined;
  const room = await loadRoom({ pool }, input.userId, threadId);
  return room === undefined ? undefined : rejected(NOT_IN_ROOMS);
}
