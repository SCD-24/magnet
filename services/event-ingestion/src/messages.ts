import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type { AttachmentRef } from '@magnet/runtime-contracts';
import {
  EVENT_TYPES,
  hasTextOrAttachments,
  messageReceivedBaseSchema,
  normalizeMentionHyphens,
} from '@magnet/runtime-contracts';
import {
  AuthError,
  BodyTooLargeError,
  applyCors,
  readJsonBody,
  sendError,
  sendJson,
} from '@magnet/service-kit';
import type { BearerVerifier, Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import type { ZodType } from 'zod';
import { ulid } from 'ulid';

/** Maximum accepted request body size in bytes. */
export const MAX_BODY_BYTES = 65_536; // 64 KiB
/** Maximum number of mentions recorded per message. */
export const MAX_MENTIONS = 10;

const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_SERVICE_UNAVAILABLE = 503;
/** Seconds a caller should wait before retrying after an auth discovery failure. */
export const AUTH_RETRY_AFTER_SECONDS = 5;
const BEARER_PATTERN = /^Bearer\s+\S+/i;
const MENTION_PATTERN = /@([a-z0-9-]+)/g;
// channel is set only by the mTLS channel route, never by a web caller.
const bodySchema = messageReceivedBaseSchema
  .omit({ mentions: true, channel: true })
  .refine(hasTextOrAttachments, { error: 'message needs text or an attachment', path: ['text'] });

const INSERT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, $2, $3::jsonb, now(), $4, $5, 'user')`;
const WEB_SOURCE = 'web-app';
// A room IS a thread (room.id = threadId). RLS limits both reads to the caller's own rooms.
const ROOM_SQL = 'SELECT archived_at FROM runtime.room WHERE id = $1';
const MEMBER_SQL = 'SELECT 1 FROM runtime.room_member WHERE room_id = $1 AND agent_id = $2';
// Read by event_ingestion_writer (0273 grants SELECT); RLS also limits it to the caller's rows.
const THREAD_STATE_SQL =
  'SELECT archived_at FROM runtime.thread_state WHERE thread_id = $1 AND user_id = $2';

/** Why a message to a room was refused. */
interface Rejection {
  status: number;
  code: string;
  message: string;
}

/** Dependencies of the messages handler. */
export interface MessagesDeps {
  verifier: BearerVerifier;
  users: {
    resolveUser(req: {
      issuer: string;
      subject: string;
    }): Promise<{ userId: string; status: string }>;
  };
  pool: pg.Pool;
  webOrigin: string;
  logger: Logger;
}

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

type Resolved = { userId: string } | { blocked: 'account_pending' | 'account_rejected' } | null;

async function resolveUserId(deps: MessagesDeps, req: IncomingMessage): Promise<Resolved> {
  const identity = await deps.verifier.verify(req.headers.authorization);
  try {
    const { userId, status } = await deps.users.resolveUser({
      issuer: identity.issuer,
      subject: identity.subject,
    });
    if (status === 'approved') return { userId };
    return { blocked: status === 'rejected' ? 'account_rejected' : 'account_pending' };
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return null;
    throw err;
  }
}

async function readRaw(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return (await readJsonBody(req, MAX_BODY_BYTES)) ?? null;
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, HTTP_PAYLOAD_TOO_LARGE, 'payload_too_large', 'request body too large');
    } else if (err instanceof SyntaxError) {
      sendError(res, HTTP_BAD_REQUEST, 'invalid_json', 'invalid json');
    } else {
      throw err;
    }
    return undefined;
  }
}

/**
 * Read, cap and validate a JSON body, answering 400/413 on failure.
 * @param req - the request.
 * @param res - the response.
 * @param schema - zod schema the body must satisfy.
 * @returns the parsed data, or undefined when a response was already sent.
 */
export async function parseBody<T>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: ZodType<T>,
): Promise<T | undefined> {
  const raw = await readRaw(req, res);
  if (raw === undefined) return undefined;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fields = z.flattenError(parsed.error).fieldErrors;
    sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid request body', { fields });
    return undefined;
  }
  return parsed.data;
}

/**
 * Append a message.received event (trust user) under the user's RLS context.
 * @param pool - connection pool.
 * @param userId - owning user ULID.
 * @param source - event source label.
 * @param payload - event payload.
 * @returns the new event id.
 */
export async function insertMessageEvent(
  pool: pg.Pool,
  userId: string,
  source: string,
  payload: Record<string, unknown>,
): Promise<string> {
  return withUserContext(pool, userId, (client) =>
    appendMessageEvent(client, userId, source, payload),
  );
}

async function appendMessageEvent(
  client: pg.PoolClient,
  userId: string,
  source: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const eventId = ulid();
  const type = EVENT_TYPES.messageReceived;
  await client.query(INSERT_SQL, [eventId, type, JSON.stringify(payload), userId, source]);
  return eventId;
}

/**
 * Refuse a message to an archived 1:1 thread (409). A non-room thread is refused only when its
 * thread_state row is archived; a missing row means it is not archived.
 */
async function checkArchivedThread(
  client: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<Rejection | null> {
  const state = await client.query<{ archived_at: Date | null }>(THREAD_STATE_SQL, [
    threadId,
    userId,
  ]);
  if (state.rows[0]?.archived_at == null) return null;
  return { status: HTTP_CONFLICT, code: 'thread_archived', message: 'thread is archived' };
}

/**
 * When the thread is one of the caller's rooms, refuse an archived room (409) and a target agent
 * that is not a member (400). Any other thread id is a 1:1 thread: see checkArchivedThread.
 */
async function checkRoom(
  client: pg.PoolClient,
  userId: string,
  threadId: string,
  targetAgentId: string | undefined,
): Promise<Rejection | null> {
  const room = await client.query<{ archived_at: Date | null }>(ROOM_SQL, [threadId]);
  const found = room.rows[0];
  if (found === undefined) return checkArchivedThread(client, userId, threadId);
  if (found.archived_at !== null) {
    return { status: HTTP_CONFLICT, code: 'room_archived', message: 'room is archived' };
  }
  if (targetAgentId === undefined) return null;
  const member = await client.query(MEMBER_SQL, [threadId, targetAgentId]);
  if ((member.rowCount ?? 0) > 0) return null;
  const message = 'targetAgentId is not a member of the room';
  return { status: HTTP_BAD_REQUEST, code: 'invalid_target_agent', message };
}

interface WebMessage {
  text?: string | undefined;
  threadId: string;
  targetAgentId?: string | undefined;
  attachments?: AttachmentRef[] | undefined;
  side?: boolean | undefined;
}

/**
 * Build the stored payload. `side` is kept only when true: a false or absent flag is stored as
 * no key at all.
 */
function webPayload(body: WebMessage, text: string): Record<string, unknown> {
  const { side, ...rest } = body;
  const sideFlag = side === true ? { side: true } : {};
  return { ...rest, text, mentions: extractMentions(text), ...sideFlag };
}

function insertEvent(
  pool: pg.Pool,
  userId: string,
  body: WebMessage,
): Promise<{ eventId: string } | Rejection> {
  const text = (body.text ?? '').trim();
  const payload = webPayload(body, text);
  return withUserContext(pool, userId, async (client) => {
    const rejected = await checkRoom(client, userId, body.threadId, body.targetAgentId);
    if (rejected !== null) return rejected;
    return { eventId: await appendMessageEvent(client, userId, WEB_SOURCE, payload) };
  });
}

/** Answer a failed authentication: 503 when the IdP is unreachable, 401 when the token is bad. */
function sendAuthError(res: ServerResponse, err: AuthError): void {
  if (err.reason === 'discovery') {
    res.setHeader('Retry-After', String(AUTH_RETRY_AFTER_SECONDS));
    const message = 'authentication service unavailable';
    sendError(res, HTTP_SERVICE_UNAVAILABLE, 'auth_unavailable', message);
    return;
  }
  sendError(res, HTTP_UNAUTHORIZED, 'unauthorized', 'authentication required');
}

async function authenticate(deps: MessagesDeps, req: IncomingMessage, res: ServerResponse) {
  if (!BEARER_PATTERN.test(req.headers.authorization ?? '')) {
    sendError(res, HTTP_UNAUTHORIZED, 'unauthorized', 'authentication required');
    return undefined;
  }
  try {
    const resolved = await resolveUserId(deps, req);
    if (resolved === null) {
      sendError(res, HTTP_FORBIDDEN, 'user_not_provisioned', 'user not provisioned');
      return undefined;
    }
    if ('blocked' in resolved) {
      sendJson(res, HTTP_FORBIDDEN, { error: resolved.blocked });
      return undefined;
    }
    return resolved.userId;
  } catch (err) {
    if (!(err instanceof AuthError)) throw err;
    sendAuthError(res, err);
    return undefined;
  }
}

/**
 * Create the request listener serving POST /v1/messages.
 * @param deps - verifier, user directory client, pool, allowed web origin and logger.
 * @returns a RequestListener.
 */
export function createMessagesHandler(deps: MessagesDeps): RequestListener {
  return async (req, res) => {
    if (applyCors(req, res, deps.webOrigin)) return;
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || path !== '/v1/messages') {
      sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
      return;
    }
    const userId = await authenticate(deps, req, res);
    if (userId === undefined) return;
    const body = await parseBody(req, res, bodySchema);
    if (body === undefined) return;
    const inserted = await insertEvent(deps.pool, userId, body);
    if ('status' in inserted) {
      sendError(res, inserted.status, inserted.code, inserted.message);
      return;
    }
    const { eventId } = inserted;
    deps.logger.info(
      { event: 'message.accepted', eventId, userId, threadId: body.threadId },
      'message accepted',
    );
    sendJson(res, HTTP_ACCEPTED, { eventId });
  };
}
