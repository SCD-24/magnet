import { HTTP_ACCEPTED } from '@magnet/service-kit';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ForkThread } from '@magnet/api-contract';
import type { ForkThreadResponse } from '@magnet/api-contract';
import { threadAgent, withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { z } from 'zod';
import { HTTP_CREATED, HTTP_NOT_FOUND, ULID, fail, invalidField, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';
import { readThreadBody } from './thread-body.js';
import {
  agentStands,
  appendCompactRequest,
  insertFork,
  isRoom,
  isRoomMember,
  messageCutoff,
  threadTitle,
} from './thread-store.js';

export interface ThreadActionsDeps {
  pool: pg.Pool;
  logger?: Logger | undefined;
}

const TITLE_MAX = 120;

const CompactThread = z.object({ agentId: z.string().min(1).optional() }).strict();

const notFound = (what: string): Outcome => fail(HTTP_NOT_FOUND, 'not_found', `${what} not found`);

function forkTitle(parent: string | null): string {
  const title = parent === null || parent.trim() === '' ? 'chat' : parent;
  return `Fork of ${title}`.slice(0, TITLE_MAX);
}

async function fork(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
  body: ForkThread,
): Promise<Outcome> {
  if ((await threadAgent(c, userId, threadId)) !== body.agentId) return notFound('thread');
  if (!(await agentStands(c, userId, body.agentId))) return notFound('thread');
  const ids = { userId, threadId, agentId: body.agentId, messageId: body.atMessageId };
  const cutoff = await messageCutoff(c, ids);
  if (cutoff === null) return notFound('message');
  const title = forkTitle(await threadTitle(c, userId, threadId));
  const row = { userId, agentId: body.agentId, title, parentThreadId: threadId };
  const forked = ulid();
  await insertFork(c, { ...row, threadId: forked, parentCutoffAt: cutoff });
  const out: ForkThreadResponse = { threadId: forked };
  return { status: HTTP_CREATED, body: out };
}

function badForkId(body: ForkThread): 'agentId' | 'atMessageId' | undefined {
  if (!ULID.test(body.agentId)) return 'agentId';
  return ULID.test(body.atMessageId) ? undefined : 'atMessageId';
}

export async function forkThread(
  deps: ThreadActionsDeps,
  userId: string,
  threadId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readThreadBody(req, res, ForkThread);
  if (body === undefined) return;
  const bad = badForkId(body);
  if (bad !== undefined) return send(res, invalidField(bad, 'must be a ULID'));
  const out = await withUserContext(deps.pool, userId, (c) => fork(c, userId, threadId, body));
  if (out.status === HTTP_CREATED) deps.logger?.info({ event: 'thread.forked' }, 'thread forked');
  send(res, out);
}

async function compactAgent(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
  agentId: string | undefined,
): Promise<{ agentId: string | null } | null> {
  if (await isRoom(c, userId, threadId)) {
    if (agentId === undefined) return { agentId: null };
    return (await isRoomMember(c, userId, threadId, agentId)) ? { agentId } : null;
  }
  const own = await threadAgent(c, userId, threadId);
  if (own === null || (agentId !== undefined && agentId !== own)) return null;
  return { agentId: own };
}

async function compact(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
  agentId: string | undefined,
): Promise<Outcome> {
  const target = await compactAgent(c, userId, threadId, agentId);
  if (target === null) return notFound('thread');
  await appendCompactRequest(c, { id: ulid(), userId, threadId, agentId: target.agentId });
  return { status: HTTP_ACCEPTED, body: { threadId, agentId: target.agentId } };
}

export async function compactThread(
  deps: ThreadActionsDeps,
  userId: string,
  threadId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readThreadBody(req, res, CompactThread, {});
  if (body === undefined) return;
  const { agentId } = body;
  if (agentId !== undefined && !ULID.test(agentId)) {
    return send(res, invalidField('agentId', 'must be a ULID'));
  }
  const out = await withUserContext(deps.pool, userId, (c) =>
    compact(c, userId, threadId, agentId),
  );
  if (out.status === HTTP_ACCEPTED) {
    deps.logger?.info({ event: 'thread.compact_requested' }, 'thread compact requested');
  }
  send(res, out);
}
