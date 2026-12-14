/**
 * The user's side of the ship gate: `POST /v1/plans/:id/gate/acknowledge` acknowledges the
 * check-defining files of the commit the user saw, `GET` and `PUT /v1/agents/:id/dev-gate` read and
 * change the agent's two switches (require the gate, force-with-lease). Each write calls one
 * function of migrations 0199/0200 as platform_api_plans inside the user's transaction; the
 * functions take the user from app.user_id. Switching the requirement off while it is on needs a
 * recent step-up: without it the answer is 403 `step_up_required` and nothing changes. The routes
 * exist only while NATIVE_DEVELOPMENT is on; with it off they answer 404 `not_found`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AckGateBody, GATE_USER_ERROR_CODES, SetDevGateBody } from '@magnet/api-contract/plan-view';
import type { DevGateView, GateUserErrorCode } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type { z } from 'zod';
import { ownedAgent } from './agent-setup.js';
import type { SetupDeps } from './setup-skill-rows.js';
import { hasFreshStepUp } from './channels.js';
import { lockDevSettings } from './development-store.js';
import { ULID } from './paging.js';
import { loadDevGate } from './plan-gate-store.js';

/** Path of a plan's gate acknowledgement; capture 1 is the plan id. */
export const PLAN_GATE_ACK_PATH = /^\/v1\/plans\/([^/]+)\/gate\/acknowledge$/;
/** Path of an agent's gate switches; capture 1 is the agent id. */
export const DEV_GATE_PATH = /^\/v1\/agents\/([^/]+)\/dev-gate$/;

/** Dependencies of the gate routes. */
export type PlanGateDeps = Pick<SetupDeps, 'pool' | 'agents' | 'nativeDevelopment'>;

/** The caller as far as the gate routes care. */
export interface GateCaller {
  userId: string;
  /** The `acr` claim; the step-up value proves a recent step-up. */
  acr?: string | undefined;
  /** The `auth_time` claim (epoch seconds); checked for step-up freshness. */
  authTime?: number | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const MS_PER_SEC = 1000;
const MAX_BODY_BYTES = 1024;
/** SQLSTATE of RAISE EXCEPTION, the refusal of a gate function. */
const REFUSAL_STATE = 'P0001';
const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
const ACK_SQL = 'SELECT runtime.plan_gate_ack($1, $2) AS r';
const SET_SQL = 'SELECT runtime.dev_agent_setting_set($1, $2, $3)';

/** Status and fixed plain message per refusal code. */
const REFUSALS: Record<GateUserErrorCode, readonly [number, string]> = {
  plan_not_found: [HTTP_NOT_FOUND, 'plan not found'],
  gate_not_waiting: [HTTP_CONFLICT, 'the gate does not wait for an acknowledgement'],
  gate_changed: [HTTP_CONFLICT, 'the gate changed; read it again'],
  step_up_required: [HTTP_FORBIDDEN, 'step-up required'],
};

/**
 * Whether a request is one of the gate routes: POST on the acknowledgement path, GET or PUT on
 * the switches path.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isPlanGateRoute(method: string | undefined, path: string): boolean {
  if (PLAN_GATE_ACK_PATH.test(path)) return method === 'POST';
  return DEV_GATE_PATH.test(path) && (method === 'GET' || method === 'PUT');
}

/** The refusal code of a gate function error, or undefined for any other error. */
function refusalOf(err: unknown): GateUserErrorCode | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== REFUSAL_STATE) {
    return undefined;
  }
  const codes: readonly string[] = GATE_USER_ERROR_CODES;
  return codes.includes(err.message) ? (err.message as GateUserErrorCode) : undefined;
}

/** Answer the refusal `code`. */
function refuse(res: ServerResponse, code: GateUserErrorCode): void {
  const [status, message] = REFUSALS[code];
  sendError(res, status, code, message);
}

/** The body parsed with `schema`; undefined after answering 413 or 422. */
async function bodyOf<T>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_UNPROCESSABLE, 'invalid_body', 'invalid body');
  return undefined;
}

/** Handle `POST /v1/plans/:id/gate/acknowledge`. */
async function acknowledge(
  deps: PlanGateDeps,
  userId: string,
  planId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ULID.test(planId)) return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  const body = await bodyOf(req, res, AckGateBody);
  if (body === undefined) return;
  try {
    const result = await withUserContext(deps.pool, userId, async (c) => {
      await c.query(ROLE_SQL);
      return (await c.query<{ r: unknown }>(ACK_SQL, [planId, body.commit])).rows[0]?.r;
    });
    sendJson(res, HTTP_OK, result);
  } catch (err) {
    const code = refusalOf(err);
    if (code === undefined) throw err;
    refuse(res, code);
  }
}

/** Handle `GET /v1/agents/:id/dev-gate`. */
async function readSwitches(
  deps: PlanGateDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<void> {
  const view = await withUserContext(deps.pool, userId, (c) => loadDevGate(c, agentId));
  sendJson(res, HTTP_OK, view);
}

/**
 * Change the switches in one transaction; the view after the change, or undefined (nothing
 * changed) when switching the requirement off needs a step-up the caller does not have. Before the
 * read it takes the advisory lock of the user scope and then of the agent scope, the order of the
 * development settings routes: a write of either scope that commits meanwhile is waited for and
 * read, never overwritten unjudged.
 */
async function changeSwitches(
  deps: PlanGateDeps,
  caller: GateCaller,
  agentId: string,
  body: SetDevGateBody,
): Promise<DevGateView | undefined> {
  return withUserContext(deps.pool, caller.userId, async (c) => {
    await lockDevSettings(c, 'user', '');
    await lockDevSettings(c, 'agent', agentId);
    const before = await loadDevGate(c, agentId);
    const off = body.require_gate === false && before.require_gate;
    const nowSec = Math.floor(Date.now() / MS_PER_SEC);
    if (off && !hasFreshStepUp(caller, nowSec)) return undefined;
    await c.query(ROLE_SQL);
    await c.query(SET_SQL, [agentId, body.require_gate ?? null, body.force_with_lease ?? null]);
    return loadDevGate(c, agentId);
  });
}

/** Handle `PUT /v1/agents/:id/dev-gate`. */
async function putSwitches(
  deps: PlanGateDeps,
  caller: GateCaller,
  agentId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await bodyOf(req, res, SetDevGateBody);
  if (body === undefined) return;
  if ((await ownedAgent(deps, caller.userId, agentId, res)) === undefined) return;
  const view = await changeSwitches(deps, caller, agentId, body);
  if (view === undefined) return refuse(res, 'step_up_required');
  sendJson(res, HTTP_OK, view);
}

/** Handle `GET` or `PUT /v1/agents/:id/dev-gate` after the flag check. */
async function devGate(
  deps: PlanGateDeps,
  caller: GateCaller,
  agentId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ULID.test(agentId)) return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  if (req.method === 'PUT') return putSwitches(deps, caller, agentId, req, res);
  if ((await ownedAgent(deps, caller.userId, agentId, res)) === undefined) return;
  return readSwitches(deps, caller.userId, agentId, res);
}

/**
 * Route a request to the gate handlers.
 * @param deps - pool, registry Agents client (the agent must be the caller's) and the
 *   NATIVE_DEVELOPMENT flag.
 * @param caller - authenticated caller; the only user whose gate a route may change.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a gate route.
 */
export function dispatchPlanGate(
  deps: PlanGateDeps,
  caller: GateCaller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isPlanGateRoute(req.method, path)) return null;
  if (deps.nativeDevelopment !== true) {
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    return Promise.resolve();
  }
  const ack = PLAN_GATE_ACK_PATH.exec(path);
  if (ack !== null) return acknowledge(deps, caller.userId, ack[1] ?? '', req, res);
  return devGate(deps, caller, DEV_GATE_PATH.exec(path)?.[1] ?? '', req, res);
}
