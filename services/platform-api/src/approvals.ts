import type { IncomingMessage, ServerResponse } from 'node:http';
import { ConnectError, Code } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type { PolicyGuard } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import {
  SCOPES,
  guardScope,
  normalizeOrigin,
  pageTasks,
  toAgentApproval,
} from './approval-fields.js';
import { parseLimit } from './paging.js';
import { storePrAnswer } from './pr-answer.js';

/** Dependencies of the approvals endpoints. */
export interface ApprovalsDeps {
  pool: pg.Pool;
  guard?: Client<typeof PolicyGuard> | undefined;
  /** Receives a warning for each failed guard call; absent logs nothing. */
  logger?: ReturnType<typeof createLogger> | undefined;
  /** NATIVE_DEVELOPMENT; without it a decision's prAnswer is ignored. */
  nativeDevelopment?: boolean | undefined;
}

/** Match for the decision path. */
export const DECISION_PATH = /^\/v1\/approvals\/([^/]+)\/decision$/;
/** Match for the per-agent approvals list path. */
export const AGENT_APPROVALS_PATH = /^\/v1\/agents\/([^/]+)\/approvals$/;
/** Path of the approvals list. */
export const APPROVALS_PATH = '/v1/approvals';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const MAX_BODY_BYTES = 4096;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const STATUSES = new Set(['pending', 'approved', 'denied', 'expired', 'consumed']);
const CONFLICTS = new Set([
  'approval_expired',
  'already_decided',
  'action_hash_mismatch',
  'run_scope_not_enforcing',
  'run_scope_high_risk',
  'run_scope_needs_host',
  'run_scope_needs_run',
  'host_not_exact',
]);

/** Upper bound on an action hash string (hex SHA-256 is 64). */
const MAX_ACTION_HASH_LEN = 256;

const decisionBody = z.object({
  approve: z.boolean(),
  actionHash: z.string().min(1).max(MAX_ACTION_HASH_LEN),
  alwaysAllow: z.boolean().optional(),
  scope: z.enum(SCOPES).optional(),
  prAnswer: z.enum(['ask', 'auto']).optional(),
});

interface ApprovalRow {
  id: string;
  task_id: string;
  agent_id: string;
  thread_id: string | null;
  action: { tool_ref?: string; destination?: string; arguments?: unknown } | null;
  risk_class: string;
  action_hash: string;
  status: string;
  expires_at: Date;
  decided_at: Date | null;
  convertible: boolean | null;
  not_convertible_reason: string | null;
  origin: unknown;
  /** Absent reads as unmarked. */
  destination_gate?: boolean | undefined;
  run_id: string | null;
  /** Absent reads as an ordinary approval. */
  sub_agent_id?: string | null | undefined;
  sub_agent_name?: string | null | undefined;
  /** Absent reads as no pull-request step. */
  pr_stage?: 'open_pr' | 'merge_pr' | null | undefined;
  pr_ask_once?: boolean | undefined;
}

/**
 * An approval's thread is the one its task was created in. A sub-agent's task (at any depth) runs
 * on a private thread nobody opens, so its approval is listed in the thread of its root task, the
 * chat the user is in. runtime.sub_agent is read under the caller's row-level security. A pending
 * approval of a cancelled task is left out: nothing will ever act on it.
 */
const LIST_SQL = `SELECT a.id, a.task_id, a.agent_id, e.payload->>'threadId' AS thread_id, a.action,
    a.risk_class, encode(a.action_hash, 'hex') AS action_hash, a.status, a.expires_at, a.decided_at,
    a.convertible, a.not_convertible_reason, a.origin, a.destination_gate, t.run_id,
    a.sub_agent_id, sa.name AS sub_agent_name, a.pr_stage, a.pr_ask_once
  FROM policy.approval a
  LEFT JOIN runtime.sub_agent sa ON sa.id = a.sub_agent_id
  LEFT JOIN runtime.task t ON t.id = a.task_id
  LEFT JOIN LATERAL (
    SELECT s.root_task_id FROM runtime.sub_agent s
    WHERE s.child_task_id = a.task_id
    ORDER BY s.id LIMIT 1
  ) spawned ON true
  LEFT JOIN LATERAL (
    SELECT ev.payload FROM event_log.event ev
    WHERE ev.task_id = COALESCE(spawned.root_task_id, a.task_id) AND ev.type = 'task.created'
    ORDER BY ev.id LIMIT 1
  ) e ON true
  WHERE a.status = $1 AND ($2::text IS NULL OR e.payload->>'threadId' = $2)
    AND (a.status <> 'pending' OR t.status IS DISTINCT FROM 'cancelled')
    AND ($3::text IS NULL OR a.id > $3)
  ORDER BY a.id LIMIT $4`;

function actionOf(r: ApprovalRow): Record<string, unknown> {
  return {
    toolRef: r.action?.tool_ref ?? null,
    destination: r.action?.destination ?? null,
    arguments: r.action?.arguments ?? null,
  };
}

/**
 * Shape one policy.approval row for the API. The guard records `convertible` and
 * `notConvertibleReason` when it asks; rows from before that carry NULL and omit both.
 * @param r - the row.
 * @returns the API approval.
 */
export function toApproval(r: ApprovalRow): Record<string, unknown> {
  return {
    id: r.id,
    taskId: r.task_id,
    agentId: r.agent_id,
    threadId: r.thread_id,
    action: actionOf(r),
    riskClass: r.risk_class,
    actionHash: r.action_hash,
    status: r.status,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at,
    origin: normalizeOrigin(r.origin),
    destinationGate: r.destination_gate === true,
    runId: r.run_id,
    prStage: r.pr_stage ?? null,
    prAskOnce: r.pr_ask_once === true,
    sub_agent: r.sub_agent_id == null ? null : { id: r.sub_agent_id, name: r.sub_agent_name ?? '' },
    ...(r.convertible === null ? {} : { convertible: r.convertible }),
    ...(r.not_convertible_reason === null
      ? {}
      : { notConvertibleReason: r.not_convertible_reason }),
  };
}

function bad(res: ServerResponse, code: string): void {
  sendError(res, HTTP_BAD_REQUEST, code, code.replace(/_/g, ' '));
}

/**
 * List the caller's approvals (RLS-scoped), filtered by status and optional thread.
 * @param deps - pool.
 * @param userId - tenant ULID.
 * @param q - query string.
 * @param res - response.
 */
export async function listApprovals(
  deps: ApprovalsDeps,
  userId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const status = q.get('status') ?? 'pending';
  const threadId = q.get('threadId');
  const after = q.get('after');
  const limit = parseLimit(q.get('limit'));
  if (!STATUSES.has(status)) return bad(res, 'invalid_status');
  if (threadId !== null && !ULID.test(threadId)) return bad(res, 'invalid_thread_id');
  if (after !== null && !ULID.test(after)) return bad(res, 'invalid_after');
  if (limit === undefined) return bad(res, 'invalid_limit');
  const out = await withUserContext(deps.pool, userId, (c) =>
    c.query<ApprovalRow>(LIST_SQL, [status, threadId, after, limit]),
  );
  const last = out.rows[out.rows.length - 1];
  const nextAfter = out.rows.length === limit && last !== undefined ? last.id : null;
  sendJson(res, HTTP_OK, { approvals: out.rows.map(toApproval), nextAfter });
}

type Failure = { status: number; code: string };
const UNAVAILABLE: Failure = { status: HTTP_BAD_GATEWAY, code: 'guard_unavailable' };
const BY_CODE = new Map<Code, Failure>([
  [Code.Unauthenticated, { status: HTTP_UNAUTHORIZED, code: 'unauthorized' }],
  [Code.PermissionDenied, { status: HTTP_FORBIDDEN, code: 'forbidden' }],
  [Code.NotFound, { status: HTTP_NOT_FOUND, code: 'not_found' }],
  [Code.InvalidArgument, { status: HTTP_BAD_REQUEST, code: 'invalid_request' }],
]);

function guardFailure(err: unknown): Failure {
  if (!(err instanceof ConnectError)) return UNAVAILABLE;
  if (err.code === Code.FailedPrecondition) return preconditionFailure(err.rawMessage);
  return BY_CODE.get(err.code) ?? UNAVAILABLE;
}

function preconditionFailure(reason: string): Failure {
  if (reason === 'step_up_required') return { status: HTTP_FORBIDDEN, code: reason };
  if (CONFLICTS.has(reason)) return { status: HTTP_CONFLICT, code: reason };
  return UNAVAILABLE;
}

/** Which guard call failed, as named in the warning. */
type GuardOp = 'decide' | 'list_agent' | 'convert';

/**
 * Log one failed guard call with its Connect code and reason; never the token or body.
 * @param logger - service logger; absent logs nothing.
 * @param op - the guard call that failed.
 * @param target - the approval or agent the call concerned.
 * @param err - what the guard client threw.
 */
function logGuardFailure(
  logger: ApprovalsDeps['logger'],
  op: GuardOp,
  target: { approvalId: string } | { agentId: string },
  err: unknown,
): void {
  const detail =
    err instanceof ConnectError
      ? { code: Code[err.code], reason: err.rawMessage }
      : { code: 'non_connect' };
  logger?.warn(
    { event: 'guard.approval_call_failed', op, ...detail, ...target },
    'guard call failed',
  );
}

function guardUnavailable(res: ServerResponse): void {
  sendError(res, HTTP_BAD_GATEWAY, 'guard_unavailable', 'guard unavailable');
}

function parseAgentQuery(
  agentId: string,
  q: URLSearchParams,
): { error: string } | { agentId: string; status: string; pageToken: string; pageSize: number } {
  const status = q.get('status');
  const pageToken = q.get('pageToken');
  const pageSize = parseLimit(q.get('limit'));
  if (!ULID.test(agentId)) return { error: 'invalid_agent_id' };
  if (status !== null && !STATUSES.has(status)) return { error: 'invalid_status' };
  if (pageToken !== null && !ULID.test(pageToken)) return { error: 'invalid_page_token' };
  if (pageSize === undefined) return { error: 'invalid_limit' };
  return { agentId, status: status ?? '', pageToken: pageToken ?? '', pageSize };
}

type GuardPage = Awaited<ReturnType<Client<typeof PolicyGuard>['listAgentApprovals']>>;

/**
 * Shape a guard page, adding run ids from one task lookup for the whole page. A pending approval
 * of a cancelled task is dropped: nothing will ever act on it.
 */
async function agentPage(pool: pg.Pool, userId: string, page: GuardPage): Promise<object> {
  const tasks = await pageTasks(
    pool,
    userId,
    page.approvals.map((a) => a.taskId),
  );
  const live = page.approvals.filter(
    (a) => a.status !== 'pending' || !tasks.cancelled.has(a.taskId),
  );
  return {
    approvals: live.map((a) => toAgentApproval(a, tasks.runs.get(a.taskId))),
    nextPageToken: page.nextPageToken === '' ? null : page.nextPageToken,
  };
}

/**
 * List one page of an agent's approvals via Policy Guard (tenant = the caller's validated token).
 * @param deps - guard client and pool.
 * @param userId - tenant ULID, scoping the run id lookup.
 * @param agentId - agent id from the path.
 * @param req - request (bearer is forwarded to the guard unchanged).
 * @param q - query string: status, pageToken, limit.
 * @param res - response.
 */
export async function listAgentApprovals(
  deps: ApprovalsDeps,
  userId: string,
  agentId: string,
  req: IncomingMessage,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const query = parseAgentQuery(agentId, q);
  if ('error' in query) return bad(res, query.error);
  const { guard } = deps;
  if (guard === undefined) return guardUnavailable(res);
  const userOidcToken = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  let page: GuardPage;
  try {
    page = await guard.listAgentApprovals({ ...query, userOidcToken });
  } catch (err) {
    logGuardFailure(deps.logger, 'list_agent', { agentId }, err);
    const { status: code, code: error } = guardFailure(err);
    return sendError(res, code, error, error.replace(/_/g, ' '));
  }
  // A database failure is not the guard's: it propagates like listApprovals' and answers 500.
  sendJson(res, HTTP_OK, await agentPage(deps.pool, userId, page));
}

/** Conversion refusals (not_convertible, not_approved, ...) keep the guard's own reason. */
function ruleFailure(err: unknown): string {
  if (err instanceof ConnectError && err.code === Code.FailedPrecondition) return err.rawMessage;
  return guardFailure(err).code;
}

async function convert(
  guard: Client<typeof PolicyGuard>,
  logger: ApprovalsDeps['logger'],
  approvalId: string,
  userOidcToken: string,
): Promise<{ ruleId: string | null; ruleError?: string }> {
  try {
    const r = await guard.convertApprovalToRule({ approvalId, userOidcToken });
    return { ruleId: r.ruleId };
  } catch (err) {
    logGuardFailure(logger, 'convert', { approvalId }, err);
    return { ruleId: null, ruleError: ruleFailure(err) };
  }
}

async function readBody(req: IncomingMessage): Promise<z.infer<typeof decisionBody> | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
  const parsed = decisionBody.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

async function decideAndConvert(
  deps: ApprovalsDeps,
  guard: Client<typeof PolicyGuard>,
  approvalId: string,
  body: z.infer<typeof decisionBody>,
  userOidcToken: string,
): Promise<Record<string, unknown>> {
  const { approve, actionHash, scope } = body;
  const req = { approvalId, approve, actionHash, userOidcToken, scope: guardScope(scope) };
  const d = await guard.decideApproval(req);
  if (!d.approved || body.alwaysAllow !== true) return { approved: d.approved, ruleId: null };
  return {
    approved: d.approved,
    ...(await convert(guard, deps.logger, approvalId, userOidcToken)),
  };
}

/**
 * Record a user's decision on an approval via Policy Guard; optionally convert to a rule.
 * @param deps - guard client.
 * @param userId - authenticated caller.
 * @param approvalId - approval id from the path.
 * @param req - request (bearer is forwarded to the guard unchanged).
 * @param res - response.
 */
export async function decideApproval(
  deps: ApprovalsDeps,
  userId: string,
  approvalId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readBody(req);
  if (body === undefined) return bad(res, 'invalid_body');
  const { guard } = deps;
  if (guard === undefined) return guardUnavailable(res);
  const userOidcToken = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  try {
    await storePrAnswer({ ...deps, guard }, userId, approvalId, body, userOidcToken);
    sendJson(res, HTTP_OK, await decideAndConvert(deps, guard, approvalId, body, userOidcToken));
  } catch (err) {
    logGuardFailure(deps.logger, 'decide', { approvalId }, err);
    const { status, code } = guardFailure(err);
    sendError(res, status, code, code.replace(/_/g, ' '));
  }
}
