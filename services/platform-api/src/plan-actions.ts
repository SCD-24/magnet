/**
 * The user's plan actions: `POST /v1/plans/:id/approve`, `POST /v1/plans/:id/risk/clear` and
 * `POST /v1/plans/:id/findings/:fid/acknowledge`. Each calls one function of migration 0184 in the
 * caller's user context and nothing else: platform-api holds no write on any plan table. The
 * functions take the user from app.user_id, so nothing in the body selects whose plan changes; a
 * plan of another user is refused as plan_not_found, the same as an unknown plan. They are not
 * behind NATIVE_DEVELOPMENT.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ApprovePlanBody,
  ClearPlanRiskBody,
  PLAN_USER_ERROR_CODES,
} from '@magnet/api-contract/plan-view';
import type { PlanUserErrorCode } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { ULID } from './paging.js';

/** Path that approves a plan; capture 1 is the plan id. */
export const PLAN_APPROVE_PATH = /^\/v1\/plans\/([^/]+)\/approve$/;
/** Path that clears risk flags of a plan; capture 1 is the plan id. */
export const PLAN_RISK_CLEAR_PATH = /^\/v1\/plans\/([^/]+)\/risk\/clear$/;
/** Path that acknowledges a finding; capture 1 is the plan id, capture 2 the finding id. */
export const PLAN_FINDING_ACK_PATH = /^\/v1\/plans\/([^/]+)\/findings\/([^/]+)\/acknowledge$/;

/** Dependencies of the plan action routes. */
export interface PlanActionsDeps {
  pool: pg.Pool;
}

/** Answers 200 with the fresh PlanDetail of the plan `planId`. */
export type SendPlanDetail = (planId: string) => Promise<void>;

const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const MAX_BODY_BYTES = 1024;
/** SQLSTATE of RAISE EXCEPTION, the refusal of a plan function. */
const REFUSAL_STATE = 'P0001';

/** The acknowledge route takes an empty object. */
const AckFindingBody = z.object({}).strict();

/** Status and fixed plain message per refusal code. */
const REFUSALS: Record<PlanUserErrorCode, readonly [number, string]> = {
  plan_not_found: [HTTP_NOT_FOUND, 'plan not found'],
  plan_finding_unknown: [HTTP_NOT_FOUND, 'finding not found'],
  plan_not_open: [HTTP_CONFLICT, 'plan is not open'],
  plan_not_waiting: [HTTP_CONFLICT, 'plan does not wait for this action'],
  plan_changed: [HTTP_CONFLICT, 'plan changed since it was shown'],
  plan_invalid: [HTTP_UNPROCESSABLE, 'invalid plan action'],
};

type Args = { ok: true; params: unknown[] } | { ok: false; error: z.ZodError };

/** One action: its path, its SQL and its arguments from the path ids and the raw body. */
interface PlanAction {
  path: RegExp;
  sql: string;
  args: (ids: string[], raw: unknown) => Args;
}

/** An action whose body parses with `schema` and whose SQL takes `params(ids, body)`. */
function action<T>(
  path: RegExp,
  sql: string,
  schema: z.ZodType<T>,
  params: (ids: string[], body: T) => unknown[],
): PlanAction {
  const args = (ids: string[], raw: unknown): Args => {
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? { ok: true, params: params(ids, parsed.data) }
      : { ok: false, error: parsed.error };
  };
  return { path, sql, args };
}

const ACTIONS: readonly PlanAction[] = [
  action(PLAN_APPROVE_PATH, 'SELECT runtime.plan_approve($1, $2)', ApprovePlanBody, (ids, b) => [
    ids[0],
    b.version,
  ]),
  action(
    PLAN_RISK_CLEAR_PATH,
    'SELECT runtime.plan_clear_risk($1, $2::text[], $3)',
    ClearPlanRiskBody,
    (ids, b) => [ids[0], b.flags, b.version],
  ),
  action(
    PLAN_FINDING_ACK_PATH,
    'SELECT runtime.plan_ack_finding($1, $2)',
    AckFindingBody,
    (ids) => [ids[0], ids[1]],
  ),
];

/** The request a handler answers. */
interface Ctx {
  deps: PlanActionsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
  sendDetail: SendPlanDetail;
}

/** The fields an issue names: the unknown keys, else its path ('body' for the body itself). */
function issueFields(issue: z.core.$ZodIssue): string[] {
  if (issue.code === 'unrecognized_keys') return issue.keys;
  return [issue.path.length > 0 ? issue.path.map(String).join('.') : 'body'];
}

/** Answer 422 invalid_body naming the fields that failed. */
function invalidBody(res: ServerResponse, error: z.ZodError): void {
  const fields = [...new Set(error.issues.flatMap(issueFields))];
  sendError(res, HTTP_UNPROCESSABLE, 'invalid_body', `invalid fields: ${fields.join(', ')}`, {
    fields,
  });
}

/** The refusal code of a plan function error, or undefined for any other error. */
function refusalOf(err: unknown): PlanUserErrorCode | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== REFUSAL_STATE)
    return undefined;
  const codes: readonly string[] = PLAN_USER_ERROR_CODES;
  return codes.includes(err.message) ? (err.message as PlanUserErrorCode) : undefined;
}

/** Run `a` for the path ids `ids`; any error that is not a refusal goes to the error path. */
async function runAction(c: Ctx, a: PlanAction, ids: string[]): Promise<void> {
  if (!ids.every((id) => ULID.test(id))) {
    return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  }
  const raw = await readJsonOr413(c.req, c.res, MAX_BODY_BYTES);
  if (raw === null) return;
  const args = a.args(ids, raw);
  if (!args.ok) return invalidBody(c.res, args.error);
  try {
    await withUserContext(c.deps.pool, c.userId, (client) => client.query(a.sql, args.params));
  } catch (err) {
    const code = refusalOf(err);
    if (code === undefined) throw err;
    const [status, message] = REFUSALS[code];
    return sendError(c.res, status, code, message);
  }
  return c.sendDetail(ids[0] ?? '');
}

/**
 * Whether a request is one of the plan action routes: POST on exactly the three action paths.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isPlanActionRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && ACTIONS.some((a) => a.path.test(path));
}

/**
 * Route a request to the plan action handlers.
 * @param deps - main pool.
 * @param userId - authenticated caller; the only user whose plan an action may change.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @param sendDetail - answers the fresh plan detail after a successful action.
 * @returns the handler promise, or null when the request is not a plan action route.
 */
export function dispatchPlanActions(
  deps: PlanActionsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
  sendDetail: SendPlanDetail,
): Promise<void> | null {
  if (req.method !== 'POST') return null;
  for (const a of ACTIONS) {
    const m = a.path.exec(path);
    if (m !== null) return runAction({ deps, userId, req, res, sendDetail }, a, m.slice(1));
  }
  return null;
}
