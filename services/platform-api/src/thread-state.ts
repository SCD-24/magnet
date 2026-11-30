import type { IncomingMessage, ServerResponse } from 'node:http';
import { PatchThread } from '@magnet/api-contract';
import { threadAgent, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { HTTP_CONFLICT, HTTP_NOT_FOUND, HTTP_OK, fail, invalidField, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';
import { readThreadBody } from './thread-body.js';
import { agentStands, isRoom, lockThread, readState, writeState } from './thread-store.js';
import type { PatchTarget } from './thread-store.js';

/** Dependencies of the thread state routes. */
export interface ThreadStateDeps {
  pool: pg.Pool;
}

const notFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'thread not found');

/**
 * Handle GET /v1/threads/:id/state: the thread's stored state, or the defaults (version 0) when
 * it has none.
 * @param deps - database pool.
 * @param userId - authenticated caller.
 * @param threadId - thread ULID (validated by the caller).
 * @param res - response.
 */
export async function getThreadState(
  deps: ThreadStateDeps,
  userId: string,
  threadId: string,
  res: ServerResponse,
): Promise<void> {
  const state = await withUserContext(deps.pool, userId, (c) => readState(c, userId, threadId));
  send(res, { status: HTTP_OK, body: state });
}

/**
 * Where a patch may apply: a room (goal only, no agent) or the caller's 1:1 thread (its agent);
 * an Outcome when it may not. Read under the thread's and the agent's shared state locks, so a
 * room or agent purged meanwhile is not found and gets no state row back.
 */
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

/** Apply the patch, or answer 409 with the current state when `expected_version` is stale. */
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

/**
 * Handle PATCH /v1/threads/:id: set the title, archive flag or goal of the caller's 1:1 thread, or
 * the goal of their room (a room's title and archive stay on the rooms API: 400). Answers 200 with
 * the new state, 404 for a thread that is not the caller's, 409 `version_conflict` with the
 * current `state` when `expected_version` (0: no stored state) is stale.
 * @param deps - database pool.
 * @param userId - authenticated caller.
 * @param threadId - thread ULID (validated by the caller).
 * @param req - request.
 * @param res - response.
 */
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
