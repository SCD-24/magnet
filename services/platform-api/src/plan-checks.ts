/**
 * The user's decisions on a plan's repository checks: `POST /v1/plans/:id/checks/decision`,
 * `PATCH` and `DELETE /v1/plans/:id/checks/:checkId` and `PUT /v1/plans/:id/checks/setting`. Each
 * reads the plan under the caller's row-level security for its repository key (the key never comes
 * from the request), then calls one function of migration 0196 as platform_api_plans in the same
 * transaction, and answers the fresh PlanChecksView. The functions take the user from
 * app.user_id. The routes exist only while NATIVE_DEVELOPMENT is on; with it off they answer 404.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CHECK_ID_PATTERN } from '@magnet/api-contract/plan';
import {
  CHECK_USER_ERROR_CODES,
  DecideChecksBody,
  SetCheckBody,
  SetRepoChecksBody,
} from '@magnet/api-contract/plan-view';
import type { CheckUserErrorCode, PlanChecksView } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import type { z } from 'zod';
import { ULID } from './paging.js';
import { loadPlanChecks } from './plan-checks-store.js';

/** Path of the one decision card; capture 1 is the plan id. */
export const PLAN_CHECKS_DECISION_PATH = /^\/v1\/plans\/([^/]+)\/checks\/decision$/;
/** Path of the repository's "no checks" setting; capture 1 is the plan id. */
export const PLAN_CHECKS_SETTING_PATH = /^\/v1\/plans\/([^/]+)\/checks\/setting$/;
/** Path of one approved check; capture 1 is the plan id, capture 2 the check id. */
export const PLAN_CHECK_PATH = /^\/v1\/plans\/([^/]+)\/checks\/([^/]+)$/;

/** Dependencies of the plan check routes. */
export interface PlanChecksDeps {
  pool: pg.Pool;
  /** The deployment flag NATIVE_DEVELOPMENT; the routes answer 404 unless it is true. */
  nativeDevelopment?: boolean | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
/** Room for 32 paths of 300 characters, escaped. */
const MAX_BODY_BYTES = 65_536;
/** SQLSTATE of RAISE EXCEPTION, the refusal of a check function. */
const REFUSAL_STATE = 'P0001';
/** The role the check functions run as, inside the user's transaction. */
const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
const PLAN_SQL = 'SELECT p.id, p.repo_key FROM runtime.plan p WHERE p.id = $1';

/** Status and fixed plain message per refusal code. */
const REFUSALS: Record<CheckUserErrorCode, readonly [number, string]> = {
  plan_not_found: [HTTP_NOT_FOUND, 'plan not found'],
  check_unknown: [HTTP_NOT_FOUND, 'check not found'],
  check_invalid: [HTTP_UNPROCESSABLE, 'invalid check action'],
  check_cap: [HTTP_CONFLICT, 'check limit reached'],
};

type Args = { ok: true; params: unknown[] } | { ok: false; message: string };

/** One route: its method, path, SQL and arguments from the repository key, ids and raw body. */
interface CheckRoute {
  method: string;
  path: RegExp;
  hasBody: boolean;
  sql: string;
  args: (repoKey: string, ids: string[], raw: unknown) => Args;
}

/** The first issue of a failed parse, with the field it names. */
function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return 'invalid body';
  return issue.path.length > 0
    ? `${issue.path.map(String).join('.')}: ${issue.message}`
    : issue.message;
}

/** A route whose body parses with `schema` and whose SQL takes `params(repoKey, ids, body)`. */
function route<T>(
  head: Pick<CheckRoute, 'method' | 'path' | 'sql'>,
  schema: z.ZodType<T>,
  params: (repoKey: string, ids: string[], body: T) => unknown[],
): CheckRoute {
  const args = (repoKey: string, ids: string[], raw: unknown): Args => {
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? { ok: true, params: params(repoKey, ids, parsed.data) }
      : { ok: false, message: firstIssue(parsed.error) };
  };
  return { ...head, hasBody: true, args };
}

const ROUTES: readonly CheckRoute[] = [
  route(
    {
      method: 'POST',
      path: PLAN_CHECKS_DECISION_PATH,
      sql: 'SELECT runtime.repo_check_decide($1, $2::text[], $3::text[])',
    },
    DecideChecksBody,
    (repoKey, _ids, b) => [repoKey, b.approve, b.reject],
  ),
  route(
    {
      method: 'PATCH',
      path: PLAN_CHECK_PATH,
      sql: 'SELECT runtime.repo_check_set($1, $2, $3::boolean, $4::jsonb)',
    },
    SetCheckBody,
    (repoKey, ids, b) => [
      repoKey,
      ids[1],
      b.enabled ?? null,
      b.paths === undefined ? null : JSON.stringify(b.paths),
    ],
  ),
  {
    method: 'DELETE',
    path: PLAN_CHECK_PATH,
    hasBody: false,
    sql: 'SELECT runtime.repo_check_remove($1, $2)',
    args: (repoKey, ids) => ({ ok: true, params: [repoKey, ids[1]] }),
  },
  route(
    {
      method: 'PUT',
      path: PLAN_CHECKS_SETTING_PATH,
      sql: 'SELECT runtime.repo_setting_set($1, $2)',
    },
    SetRepoChecksBody,
    (repoKey, _ids, b) => [repoKey, b.no_checks],
  ),
];

/** What one transaction of a route came to. */
type Outcome =
  | { kind: 'no_plan' }
  | { kind: 'invalid'; message: string }
  | { kind: 'done'; view: PlanChecksView };

/** The refusal code of a check function error, or undefined for any other error. */
function refusalOf(err: unknown): CheckUserErrorCode | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== REFUSAL_STATE) {
    return undefined;
  }
  const codes: readonly string[] = CHECK_USER_ERROR_CODES;
  return codes.includes(err.message) ? (err.message as CheckUserErrorCode) : undefined;
}

/** Whether the ids of a route follow their forms: the plan id a ULID, the check id its pattern. */
function idsValid(ids: string[]): boolean {
  const [plan, check] = ids;
  return ULID.test(plan ?? '') && (check === undefined || CHECK_ID_PATTERN.test(check));
}

/** The transaction of a route: the plan's key, the function as platform_api_plans, the view. */
async function transact(
  client: pg.PoolClient,
  r: CheckRoute,
  ids: string[],
  raw: unknown,
): Promise<Outcome> {
  const plan = (await client.query<{ id: string; repo_key: string }>(PLAN_SQL, [ids[0]])).rows[0];
  if (plan === undefined) return { kind: 'no_plan' };
  const args = r.args(plan.repo_key, ids, raw);
  if (!args.ok) return { kind: 'invalid', message: args.message };
  await client.query(ROLE_SQL);
  await client.query(r.sql, args.params);
  return { kind: 'done', view: await loadPlanChecks(client, plan) };
}

/** Send the answer of a finished transaction. */
function answer(res: ServerResponse, outcome: Outcome): void {
  if (outcome.kind === 'done') return sendJson(res, HTTP_OK, outcome.view);
  if (outcome.kind === 'invalid') {
    return sendError(res, HTTP_UNPROCESSABLE, 'invalid_body', outcome.message);
  }
  return sendError(res, HTTP_NOT_FOUND, 'plan_not_found', 'plan not found');
}

/** Run `r` for the path ids `ids`; any error that is not a refusal goes to the error path. */
async function runCheck(
  deps: PlanChecksDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
  call: { r: CheckRoute; ids: string[] },
): Promise<void> {
  const { r, ids } = call;
  if (!idsValid(ids)) return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  const raw = r.hasBody ? await readJsonOr413(req, res, MAX_BODY_BYTES) : undefined;
  if (raw === null) return;
  try {
    const outcome = await withUserContext(deps.pool, userId, (c) => transact(c, r, ids, raw));
    return answer(res, outcome);
  } catch (err) {
    const code = refusalOf(err);
    if (code === undefined) throw err;
    const [status, message] = REFUSALS[code];
    return sendError(res, status, code, message);
  }
}

/**
 * Whether a request is one of the plan check routes: POST on the decision path, PATCH or DELETE
 * on one check's path, PUT on the setting path.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isPlanCheckRoute(method: string | undefined, path: string): boolean {
  return ROUTES.some((r) => r.method === method && r.path.test(path));
}

/**
 * Route a request to the plan check handlers.
 * @param deps - main pool and the NATIVE_DEVELOPMENT flag.
 * @param userId - authenticated caller; the only user whose checks a route may change.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a plan check route.
 */
export function dispatchPlanChecks(
  deps: PlanChecksDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  const r = ROUTES.find((x) => x.method === req.method && x.path.test(path));
  if (r === undefined) return null;
  if (deps.nativeDevelopment !== true) {
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    return Promise.resolve();
  }
  const ids = r.path.exec(path)?.slice(1) ?? [];
  return runCheck(deps, userId, req, res, { r, ids });
}
