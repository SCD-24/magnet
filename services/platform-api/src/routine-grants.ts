import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  RoutineGrantError,
  getRoutineGrantView,
  issueRoutineGrant,
  revokeRoutineGrant,
  withUserContext,
} from '@magnet/db';
import {
  ROUTINE_GRANT_MAX_TTL_S,
  routineGrantCommandSchema,
  routineGrantLimitsSchema,
} from '@magnet/runtime-contracts';
import { z } from 'zod';
import { hasFreshStepUp } from './channels.js';
import { ULID } from './paging.js';
import { fail, invalidBody, invalidField, readBody, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';
import type { RoutinesDeps } from './routines.js';

/** Path of one routine's grant; capture 1 is the routine id (GET, PUT, DELETE). */
export const ROUTINE_GRANT_PATH = /^\/v1\/routines\/([^/]+)\/grant$/;

/** The authenticated caller as far as the grant routes care (step-up claims). */
export interface RoutineGrantCaller {
  userId: string;
  acr?: string | undefined;
  authTime?: number | undefined;
}

/** Dependencies of the grant endpoints. */
export interface RoutineGrantDeps extends RoutinesDeps {
  /** Clock in epoch milliseconds, for the step-up age; defaults to `Date.now`. */
  now?: (() => number) | undefined;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const MS_PER_SEC = 1000;
/** 32 commands of 4096 characters (4 bytes each) plus the other fields. */
const MAX_BODY_BYTES = 600_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The body of `PUT`: what the user chose and the spec hash they saw. There is no `created_at`,
 * `expires_at`, `routine_id` or `revoked_at`: the server sets them, and the schema is strict, so
 * a request that names one is refused.
 */
const putBody = z
  .object({
    spec_hash: z.string().regex(SHA256_HEX),
    commands: z.array(routineGrantCommandSchema),
    hosts: z.array(z.string()),
    limits: routineGrantLimitsSchema,
    ttl_s: z.number().int().min(1).max(ROUTINE_GRANT_MAX_TTL_S),
  })
  .strict();

/**
 * Whether a request is a routine grant route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isRoutineGrantRoute(method: string | undefined, path: string): boolean {
  return (
    ROUTINE_GRANT_PATH.test(path) && (method === 'GET' || method === 'PUT' || method === 'DELETE')
  );
}

const invalidId = (): Outcome => fail(HTTP_BAD_REQUEST, 'invalid_id', 'invalid routine id');
const routineNotFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'routine not found');

/** Map a store failure to the API's error body; anything else is rethrown. */
function grantFailure(err: unknown): Outcome {
  if (!(err instanceof RoutineGrantError)) throw err;
  if (err.code === 'invalid') return invalidField(err.field ?? 'body', err.message);
  if (err.code === 'spec_changed') {
    return fail(HTTP_CONFLICT, 'spec_changed', err.message);
  }
  return routineNotFound();
}

async function guarded(run: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await run();
  } catch (err) {
    return grantFailure(err);
  }
}

async function read(deps: RoutineGrantDeps, userId: string, rid: string): Promise<Outcome> {
  return guarded(() =>
    withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
      const view = await getRoutineGrantView(c, userId, rid);
      return view === null
        ? fail(HTTP_NOT_FOUND, 'no_grant', 'this routine has no active grant')
        : { status: HTTP_OK, body: { ...view.grant, state: view.state, now: view.now } };
    }),
  );
}

async function put(
  deps: RoutineGrantDeps,
  caller: RoutineGrantCaller,
  rid: string,
  req: IncomingMessage,
): Promise<Outcome> {
  // A grant is what the user decides while present: it needs a fresh step-up, like turning root on.
  const nowS = Math.floor((deps.now ?? Date.now)() / MS_PER_SEC);
  if (!hasFreshStepUp(caller, nowS)) {
    return fail(HTTP_FORBIDDEN, 'step_up_required', 'step-up required');
  }
  const parsed = putBody.safeParse(await readBody(req, MAX_BODY_BYTES));
  if (!parsed.success) return invalidBody(parsed.error);
  const { spec_hash: specHash, ttl_s: ttlS, ...choice } = parsed.data;
  const { userId } = caller;
  return guarded(() =>
    withUserContext(deps.pool, userId, async (c): Promise<Outcome> => ({
      status: HTTP_CREATED,
      body: await issueRoutineGrant(c, { userId, routineId: rid, specHash, ttlS, ...choice }),
    })),
  );
}

async function remove(deps: RoutineGrantDeps, userId: string, rid: string): Promise<Outcome> {
  return guarded(() =>
    withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
      const revoked = await revokeRoutineGrant(c, userId, rid);
      return revoked
        ? { status: HTTP_NO_CONTENT }
        : fail(HTTP_NOT_FOUND, 'no_grant', 'this routine has no active grant');
    }),
  );
}

/**
 * Handle the grant routes of one routine: `GET` reads the active grant with its `state` (`active`,
 * `expired` or `spec_changed`) and the server's `now`, `PUT` issues one (a fresh
 * step-up is required; the server sets `created_at` and `expires_at`, and any active grant is
 * revoked first), `DELETE` revokes it. These are user routes: agents reach the platform only
 * through the Policy Guard's routine actions, which have no grant action. Another user's routine
 * is a 404 like a missing one. Nothing reads a grant to allow a call yet.
 * @param deps - database pool and clock.
 * @param caller - authenticated caller with step-up claims.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
export async function handleRoutineGrant(
  deps: RoutineGrantDeps,
  caller: RoutineGrantCaller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const rid = ROUTINE_GRANT_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(rid)) return send(res, invalidId());
  const { userId } = caller;
  if (req.method === 'PUT') return send(res, await put(deps, caller, rid, req));
  if (req.method === 'DELETE') return send(res, await remove(deps, userId, rid));
  send(res, await read(deps, userId, rid));
}
