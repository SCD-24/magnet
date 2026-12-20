import type { IncomingMessage, ServerResponse } from 'node:http';
import { PatchThread } from '@magnet/api-contract';
import { threadAgent, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { HTTP_CONFLICT, HTTP_NOT_FOUND, HTTP_OK, fail, invalidField, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';
import { readThreadBody } from './thread-body.js';
import { agentStands, isRoom, lockThread, readState, writeState } from './thread-store.js';
import type { PatchTarget } from './thread-store.js';

export interface ThreadStateDeps {
  pool: pg.Pool;
}

const notFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'thread not found');

export async function getThreadState(
  deps: ThreadStateDeps,
  userId: string,
  threadId: string,
  res: ServerResponse,
): Promise<void> {
  const state = await withUserContext(deps.pool, userId, (c) => readState(c, userId, threadId));
  send(res, { status: HTTP_OK, body: state });
}

async function patchTarget(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
  body: PatchThread,
): Promise<PatchTarget | Outcome> {
  await lockThread(c, userId, threadId);
  if (await isRoom(c, userId, threadId)) {
    if (body.title === undefined && body.archived === undefined) {
      return { threadId, userId, agentId: null };
    }
    const field = body.title === undefined ? 'archived' : 'title';
    return invalidField(field, "a room's title and archive are set through the rooms API");
  }
  const agentId = await threadAgent(c, userId, threadId);
  if (agentId === null || !(await agentStands(c, userId, agentId))) return notFound();
  return { threadId, userId, agentId };
}

async function applyPatch(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
  body: PatchThread,
): Promise<Outcome> {
  const target = await patchTarget(c, userId, threadId, body);
  if ('status' in target) return target;
  const saved = await writeState(c, target, body);
  if (saved !== null) return { status: HTTP_OK, body: saved };
  const state = await readState(c, userId, threadId);
  return fail(HTTP_CONFLICT, 'version_conflict', 'thread state changed', { state });
}

export async function patchThread(
  deps: ThreadStateDeps,
  userId: string,
  threadId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readThreadBody(req, res, PatchThread);
  if (body === undefined) return;
  const out = await withUserContext(deps.pool, userId, (c) =>
    applyPatch(c, userId, threadId, body),
  );
  send(res, out);
}
