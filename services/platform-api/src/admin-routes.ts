import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { isAdminEmail, sendError, sendJson } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';
import type pg from 'pg';
import { currentAccountCap } from './account-cap.js';
import { LICENSE_PATH, saveLicense } from './admin-license.js';
import type { AdminLicenseDeps } from './admin-license.js';
import { ADMIN_FEEDBACK_PATH, listFeedback } from './admin-feedback.js';

/** Dependencies of the admin routes. */
export interface AdminDeps extends AdminLicenseDeps {
  userDirectory: Client<typeof UserDirectory>;
  pool: pg.Pool;
}

/** The caller facts the admin check needs. */
export interface AdminCaller {
  userId: string;
  email?: string | undefined;
  emailVerified: boolean;
  /** The local-mode first-admin claim holder, as the registry answered at sign-in (0327). */
  firstAdmin?: boolean | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const LIST_PATH = '/v1/admin/users';
const DECISIONS_PATH = '/v1/admin/decisions';
const DECISIONS_LIMIT = 50;
const GET_PATHS = [LIST_PATH, DECISIONS_PATH, ADMIN_FEEDBACK_PATH];
const CURSOR = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DECIDE_PATH = /^\/v1\/admin\/users\/([^/]+)\/(approve|reject)$/;
const BASE = 'http://localhost';
/** The registry's refusal of an approval beyond the account cap, and the API error code. */
const CAP_REACHED = 'account_cap_reached';
/** Capture group of the approve/reject verb in {@link DECIDE_PATH}. */
const DECISION_GROUP = 2;

/**
 * Whether the caller is an admin: a verified token email in MAGNET_ADMIN_EMAILS (read per call), or the
 * holder of the local-mode first-admin claim, which the registry reports only when MAGNET_FIRST_USER_ADMIN=1
 * and the issuer is a loopback http one.
 * @param c - the caller.
 */
export function isAdminCaller(c: AdminCaller): boolean {
  return c.firstAdmin === true || isAdminEmail(c.email, c.emailVerified);
}

/** Whether the request targets an admin route. */
export function isAdminRoute(method: string | undefined, path: string): boolean {
  if (method === 'GET') return GET_PATHS.includes(path);
  if (method === 'PUT') return path === LICENSE_PATH;
  return method === 'POST' && DECIDE_PATH.test(path);
}

function mapRegistryError(err: unknown, res: ServerResponse): boolean {
  if (!(err instanceof ConnectError)) return false;
  if (err.code === Code.PermissionDenied) {
    sendError(res, HTTP_FORBIDDEN, 'forbidden', 'forbidden');
  } else if (err.code === Code.InvalidArgument) {
    sendError(res, HTTP_BAD_REQUEST, 'cannot_decide_self', 'cannot decide own account');
  } else if (err.code === Code.FailedPrecondition) {
    sendError(res, HTTP_CONFLICT, 'invalid_transition', 'invalid transition');
  } else if (err.code === Code.NotFound) {
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  } else return false;
  return true;
}

/**
 * Answer a failed DecideAccount; false when the error is not one the route maps. The cap refusal
 * is matched on code and message: the transport also raises ResourceExhausted.
 */
function mapDecideError(err: unknown, cap: number, res: ServerResponse): boolean {
  const atCap =
    err instanceof ConnectError &&
    err.code === Code.ResourceExhausted &&
    err.rawMessage === CAP_REACHED;
  if (!atCap) return mapRegistryError(err, res);
  const body = { error: CAP_REACHED, max_accounts: cap };
  sendError(res, HTTP_CONFLICT, CAP_REACHED, 'account cap reached', body);
  return true;
}

type Account = Awaited<
  ReturnType<AdminDeps['userDirectory']['listPendingAccounts']>
>['accounts'][number];

function toUserView(a: Account): object {
  return {
    id: a.userId,
    username: a.username,
    email: a.email,
    emailVerified: a.emailVerified,
    signedUpAt: a.signedUpAt,
    status: a.status,
  };
}

async function listUsers(
  deps: AdminDeps,
  c: AdminCaller,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const status = new URL(req.url ?? '/', BASE).searchParams.get('status') ?? 'pending';
  if (status !== 'pending' && status !== 'rejected') {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_status', 'invalid status');
  }
  let accounts;
  try {
    ({ accounts } = await deps.userDirectory.listPendingAccounts({
      actorUserId: c.userId,
      actorEmail: c.email ?? '',
      actorEmailVerified: c.emailVerified,
      status,
    }));
  } catch (err) {
    if (mapRegistryError(err, res)) return;
    throw err;
  }
  sendJson(res, HTTP_OK, { users: accounts.map(toUserView) });
}

type Decision = Awaited<
  ReturnType<AdminDeps['userDirectory']['listAccountDecisions']>
>['decisions'][number];

function toDecisionView(d: Decision): object {
  return {
    id: d.id,
    decidedAt: d.decidedAt,
    decision: d.decision,
    admin: { username: d.adminUsername, deleted: d.adminDeleted },
    person: { username: d.personUsername, deleted: d.personDeleted },
  };
}

/** The validated cursor of a decisions request: '' for the first page, null when malformed. */
function readCursor(q: URLSearchParams): string | null {
  const cursor = q.get('cursor') ?? '';
  return cursor === '' || CURSOR.test(cursor) ? cursor : null;
}

async function fetchDecisions(deps: AdminDeps, c: AdminCaller, cursor: string) {
  return deps.userDirectory.listAccountDecisions({
    actorUserId: c.userId,
    actorEmail: c.email ?? '',
    actorEmailVerified: c.emailVerified,
    limit: DECISIONS_LIMIT,
    cursor,
  });
}

async function listDecisions(
  deps: AdminDeps,
  c: AdminCaller,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const cursor = readCursor(q);
  if (cursor === null) return sendError(res, HTTP_BAD_REQUEST, 'invalid_cursor', 'invalid cursor');
  let page;
  try {
    page = await fetchDecisions(deps, c, cursor);
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.InvalidArgument) {
      return sendError(res, HTTP_BAD_REQUEST, 'invalid_cursor', 'invalid cursor');
    }
    if (mapRegistryError(err, res)) return;
    throw err;
  }
  const next = page.nextCursor === '' ? null : page.nextCursor;
  sendJson(res, HTTP_OK, { decisions: page.decisions.map(toDecisionView), nextCursor: next });
}

async function decide(
  deps: AdminDeps,
  c: AdminCaller,
  targetUserId: string,
  approve: boolean,
  res: ServerResponse,
): Promise<void> {
  const cap = await currentAccountCap();
  try {
    await deps.userDirectory.decideAccount({
      actorUserId: c.userId,
      targetUserId,
      approve,
      actorEmail: c.email ?? '',
      actorEmailVerified: c.emailVerified,
      cap,
    });
  } catch (err) {
    if (mapDecideError(err, cap, res)) return;
    throw err;
  }
  sendJson(res, HTTP_OK, { id: targetUserId, status: approve ? 'approved' : 'rejected' });
}

/** The admin lists: feedback reports, account decisions, else accounts. */
function read(
  deps: AdminDeps,
  c: AdminCaller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  if (path === ADMIN_FEEDBACK_PATH) return listFeedback(deps.pool, c.userId, q, res);
  return path === DECISIONS_PATH ? listDecisions(deps, c, q, res) : listUsers(deps, c, req, res);
}

/**
 * Handle the admin routes (list pending, decisions and feedback, approve, reject, save the license
 * key); non-admins get 403.
 * @param deps - admin dependencies.
 * @param c - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param q - parsed query string.
 * @param res - response.
 */
export async function handleAdmin(
  deps: AdminDeps,
  c: AdminCaller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  if (!isAdminCaller(c)) {
    return sendError(res, HTTP_FORBIDDEN, 'forbidden', 'forbidden', { error: 'forbidden' });
  }
  if (req.method === 'GET') return read(deps, c, req, path, q, res);
  if (req.method === 'PUT') return saveLicense(deps, c.userId, req, res);
  const m = DECIDE_PATH.exec(path);
  const id = m?.[1] ?? '';
  if (!ULID.test(id)) return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  if (id === c.userId) {
    return sendError(res, HTTP_BAD_REQUEST, 'cannot_decide_self', 'cannot decide own account');
  }
  return decide(deps, c, id, m?.[DECISION_GROUP] === 'approve', res);
}
