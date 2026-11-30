import type { IncomingMessage, ServerResponse } from 'node:http';
import { ULID, invalidId, send } from './rooms-http.js';
import { compactThread, forkThread } from './thread-actions.js';
import type { ThreadActionsDeps } from './thread-actions.js';
import { getThreadContext } from './thread-context.js';
import type { ThreadContextDeps } from './thread-context.js';
import { getThreadState, patchThread } from './thread-state.js';

/** Path of a thread's state (GET); capture 1 is the thread id. */
export const THREAD_STATE_PATH = /^\/v1\/threads\/([^/:]+)\/state$/;
/** Path of a thread (PATCH); capture 1 is the thread id. */
export const THREAD_PATH = /^\/v1\/threads\/([^/:]+)$/;
/** Path of a thread fork (POST); capture 1 is the parent thread id. */
export const THREAD_FORK_PATH = /^\/v1\/threads\/([^/:]+):fork$/;
/** Path of a thread compact request (POST); capture 1 is the thread id. */
export const THREAD_COMPACT_PATH = /^\/v1\/threads\/([^/:]+):compact$/;
/** Path of a thread's context usage (GET); capture 1 is the thread id. */
export const THREAD_CONTEXT_PATH = /^\/v1\/threads\/([^/:]+)\/context$/;

/** Dependencies of the thread routes. */
export type ThreadRoutesDeps = ThreadActionsDeps & ThreadContextDeps;

type Handler = (
  deps: ThreadRoutesDeps,
  userId: string,
  threadId: string,
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

/** Each route: method, path, handler. */
const ROUTES: readonly [string, RegExp, Handler][] = [
  ['GET', THREAD_STATE_PATH, (d, u, t, _q, r) => getThreadState(d, u, t, r)],
  ['PATCH', THREAD_PATH, patchThread],
  ['POST', THREAD_FORK_PATH, forkThread],
  ['POST', THREAD_COMPACT_PATH, compactThread],
  ['GET', THREAD_CONTEXT_PATH, (d, u, t, _q, r) => getThreadContext(d, u, t, r)],
];

/** The matching route's handler and thread id, or undefined. */
function match(method: string | undefined, path: string): [Handler, string] | undefined {
  for (const [m, re, handler] of ROUTES) {
    const hit = method === m ? re.exec(path) : null;
    if (hit !== null) return [handler, hit[1] ?? ''];
  }
  return undefined;
}

/**
 * Whether a request is one of the thread routes (state, patch, fork, compact, context).
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isThreadRoute(method: string | undefined, path: string): boolean {
  return match(method, path) !== undefined;
}

/**
 * The thread route handler for a request, or null when the request is not a thread route. A
 * thread id that is not a ULID answers 400 `invalid_id`.
 * @param deps - database pool, ModelGateway client and logger.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
export function dispatchThreads(
  deps: ThreadRoutesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  const hit = match(req.method, path);
  if (hit === undefined) return null;
  const [handler, threadId] = hit;
  if (!ULID.test(threadId)) return Promise.resolve(send(res, invalidId('thread')));
  return handler(deps, userId, threadId, req, res);
}
