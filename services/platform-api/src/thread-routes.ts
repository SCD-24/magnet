import type { IncomingMessage, ServerResponse } from 'node:http';
import { ULID, invalidId, send } from './rooms-http.js';
import { compactThread, forkThread } from './thread-actions.js';
import type { ThreadActionsDeps } from './thread-actions.js';
import { getThreadContext } from './thread-context.js';
import type { ThreadContextDeps } from './thread-context.js';
import { getThreadDecisions } from './thread-decisions.js';
import type { ThreadDecisionsDeps } from './thread-decisions.js';
import { getThreadState, patchThread } from './thread-state.js';

export const THREAD_STATE_PATH = /^\/v1\/threads\/([^/:]+)\/state$/;
export const THREAD_PATH = /^\/v1\/threads\/([^/:]+)$/;
export const THREAD_FORK_PATH = /^\/v1\/threads\/([^/:]+):fork$/;
export const THREAD_COMPACT_PATH = /^\/v1\/threads\/([^/:]+):compact$/;
export const THREAD_CONTEXT_PATH = /^\/v1\/threads\/([^/:]+)\/context$/;
export const THREAD_DECISIONS_PATH = /^\/v1\/threads\/([^/:]+)\/decisions$/;

export type ThreadRoutesDeps = ThreadActionsDeps & ThreadContextDeps & ThreadDecisionsDeps;

type Handler = (
  deps: ThreadRoutesDeps,
  userId: string,
  threadId: string,
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

const ROUTES: readonly [string, RegExp, Handler][] = [
  ['GET', THREAD_STATE_PATH, (d, u, t, _q, r) => getThreadState(d, u, t, r)],
  ['PATCH', THREAD_PATH, patchThread],
  ['POST', THREAD_FORK_PATH, forkThread],
  ['POST', THREAD_COMPACT_PATH, compactThread],
  ['GET', THREAD_CONTEXT_PATH, (d, u, t, _q, r) => getThreadContext(d, u, t, r)],
  ['GET', THREAD_DECISIONS_PATH, (d, u, t, _q, r) => getThreadDecisions(d, u, t, r)],
];

function match(method: string | undefined, path: string): [Handler, string] | undefined {
  for (const [m, re, handler] of ROUTES) {
    const hit = method === m ? re.exec(path) : null;
    if (hit !== null) return [handler, hit[1] ?? ''];
  }
  return undefined;
}

export function isThreadRoute(method: string | undefined, path: string): boolean {
  return match(method, path) !== undefined;
}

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
