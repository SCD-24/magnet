import { Code, ConnectError } from '@connectrpc/connect';
import { isAdminEmail } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { claimFirstAdmin, isFirstAdmin } from './first-admin.js';

const FALLBACK_USERNAME = 'user';
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** SQLSTATE decide_account raises when approving at the account cap (0250_account_cap.sql). */
const ACCOUNT_CAP_REACHED = 'MA001';

interface EnsureRow {
  id: string;
  username: string;
  default_agent_id: string | null;
  created: boolean;
  status: string;
}

interface EnsureReq {
  issuer: string;
  subject: string;
  preferredUsername: string;
  email: string;
  emailVerified: boolean;
  name: string;
  /** Verified lease cap from Platform API; passed to the database as given (it reads < 1 as 1). */
  cap: number;
}

interface EnsureResult {
  userId: string;
  username: string;
  defaultAgentId: string;
  created: boolean;
  status: string;
  /** Holds the local-mode first-admin claim (0327); false unless MAGNET_FIRST_USER_ADMIN=1. */
  firstAdmin: boolean;
}

interface AccountRow {
  user_id: string;
  username: string;
  email: string | null;
  email_verified: boolean;
  signed_up_at: Date;
  status: string;
}

/**
 * Whether the caller is an admin: a verified email that is in MAGNET_ADMIN_EMAILS (read per call,
 * fail closed). Nothing is stored.
 * @param email - the actor's email.
 * @param emailVerified - whether the identity provider verified it.
 * @returns true for an admin actor.
 */
export function isAdminActor(email: string, emailVerified: boolean): boolean {
  return isAdminEmail(email, emailVerified);
}

/**
 * Require a ULID value.
 * @param value - value to check.
 * @param field - field name for the error.
 */
export function requireUlid(value: string, field: string): void {
  if (!ULID_RE.test(value)) {
    throw new ConnectError(`${field} must be a ULID`, Code.InvalidArgument);
  }
}

/**
 * Require an admin actor: a verified email in MAGNET_ADMIN_EMAILS, or the holder of the local-mode
 * first-admin claim (only while MAGNET_FIRST_USER_ADMIN=1).
 * @param pool - pg pool.
 * @param req - the actor's user id, email and verified flag.
 */
export async function requireAdmin(
  pool: pg.Pool,
  req: { actorUserId: string; actorEmail: string; actorEmailVerified: boolean },
): Promise<void> {
  if (isAdminActor(req.actorEmail, req.actorEmailVerified)) return;
  if (await isFirstAdmin(pool, req.actorUserId)) return;
  throw new ConnectError('admin only', Code.PermissionDenied);
}

/**
 * Sanitise a preferred username to [a-z0-9-]; falls back to 'user' when empty.
 * @param raw - preferred_username claim.
 * @returns a non-empty lowercase username.
 */
export function sanitizeUsername(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]/g, '');
  return cleaned === '' ? FALLBACK_USERNAME : cleaned;
}

/**
 * Require issuer and subject.
 * @param req - request carrying the identity.
 */
export function requireIdentity(req: { issuer: string; subject: string }): void {
  if (req.issuer === '' || req.subject === '') {
    throw new ConnectError('issuer and subject are required', Code.InvalidArgument);
  }
}

/**
 * Build ensure_user SQL params.
 * @param req - ensure request.
 * @returns positional params.
 */
export function toEnsureParams(req: EnsureReq): unknown[] {
  // Only a verified email is trusted, for admin matching and for storage.
  const email = req.email.trim().toLowerCase();
  return [
    ulid(),
    req.issuer,
    req.subject,
    sanitizeUsername(req.preferredUsername),
    email === '' ? null : email,
    req.emailVerified,
    req.name === '' ? null : req.name,
    isAdminActor(email, req.emailVerified),
    req.cap,
  ];
}

/**
 * Map an ensure_user row to the response.
 * @param row - the row, if any.
 * @returns the ensure result.
 */
export function toEnsureResult(row: EnsureRow | undefined): EnsureResult {
  if (row === undefined) throw new ConnectError('ensure_user returned no row', Code.Internal);
  return {
    userId: row.id,
    username: row.username,
    defaultAgentId: row.default_agent_id ?? '',
    created: row.created,
    status: row.status,
    firstAdmin: false,
  };
}

/**
 * Build the ensureUser handler.
 * @param pool - pg pool.
 * @returns the handler.
 */
export function makeEnsureUser(pool: pg.Pool): (req: EnsureReq) => Promise<EnsureResult> {
  return async (req) => {
    requireIdentity(req);
    const res = await pool.query<EnsureRow>(
      `SELECT id, username, default_agent_id, created, status
       FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      toEnsureParams(req),
    );
    const user = toEnsureResult(res.rows[0]);
    // Local-mode first-admin rule (0327): off unless MAGNET_FIRST_USER_ADMIN=1 and a loopback http issuer.
    if (!(await claimFirstAdmin(pool, user.userId, req.issuer))) return user;
    return { ...user, firstAdmin: true, status: await accountStatus(pool, user.userId) };
  };
}

async function accountStatus(pool: pg.Pool, userId: string): Promise<string> {
  const st = await pool.query<{ status: string | null }>(
    'SELECT registry.get_account_status($1) AS status',
    [userId],
  );
  return st.rows[0]?.status ?? 'pending';
}

/**
 * Build the resolveUser handler.
 * @param pool - pg pool.
 * @returns the handler.
 */
export function makeResolveUser(
  pool: pg.Pool,
): (req: { issuer: string; subject: string }) => Promise<{ userId: string; status: string }> {
  return async (req) => {
    requireIdentity(req);
    const res = await pool.query<{ user_id: string | null }>(
      'SELECT registry.resolve_user($1, $2) AS user_id',
      [req.issuer, req.subject],
    );
    const id = res.rows[0]?.user_id ?? null;
    if (id === null) throw new ConnectError('user not found', Code.NotFound);
    // Read-only: never ensure_user. No account row reads as pending.
    return { userId: id, status: await accountStatus(pool, id) };
  };
}

/**
 * Build the getAccountStatus handler.
 * @param pool - pg pool.
 * @returns the handler.
 */
export function makeGetAccountStatus(
  pool: pg.Pool,
): (req: { userId: string }) => Promise<{ status: string }> {
  return async (req) => {
    requireUlid(req.userId, 'user_id');
    return { status: await accountStatus(pool, req.userId) };
  };
}

/**
 * Validate the list status filter and pick the SQL function.
 * @param status - requested status.
 * @returns the registry function name.
 */
export function requireListStatus(status: string): string {
  if (status !== '' && status !== 'pending' && status !== 'rejected') {
    throw new ConnectError('status must be pending or rejected', Code.InvalidArgument);
  }
  return status === 'rejected' ? 'list_rejected_accounts' : 'list_pending_accounts';
}

/**
 * Map an account row to the response shape.
 * @param r - db row.
 * @returns the account message.
 */
export function mapAccountRow(r: AccountRow): {
  userId: string;
  username: string;
  email: string;
  emailVerified: boolean;
  signedUpAt: string;
  status: string;
} {
  return {
    userId: r.user_id,
    username: r.username,
    email: r.email ?? '',
    emailVerified: r.email_verified,
    signedUpAt: r.signed_up_at.toISOString(),
    status: r.status,
  };
}

/**
 * Build the listPendingAccounts handler.
 * @param pool - pg pool.
 * @returns the handler.
 */
export function makeListPendingAccounts(pool: pg.Pool) {
  return async (req: {
    actorUserId: string;
    actorEmail: string;
    actorEmailVerified: boolean;
    status: string;
  }) => {
    requireUlid(req.actorUserId, 'actor_user_id');
    await requireAdmin(pool, req);
    const fn = requireListStatus(req.status);
    const res = await pool.query<AccountRow>(
      `SELECT user_id, username, email, email_verified, signed_up_at, status FROM registry.${fn}()`,
    );
    return { accounts: res.rows.map(mapAccountRow) };
  };
}

/**
 * Translate a decide_account DB error into a ConnectError (or rethrow).
 * @param err - the thrown error.
 * @returns never; always throws.
 */
export function translateDecideError(err: unknown): never {
  // Matched on the SQLSTATE, never the message text; distinct from 'invalid account decision'.
  if ((err as { code?: unknown } | null)?.code === ACCOUNT_CAP_REACHED) {
    throw new ConnectError('account_cap_reached', Code.ResourceExhausted);
  }
  if (err instanceof Error && /not found/.test(err.message)) {
    throw new ConnectError('account not found', Code.NotFound);
  }
  if (err instanceof Error && /must differ/.test(err.message)) {
    throw new ConnectError('actor cannot decide own account', Code.InvalidArgument);
  }
  if (err instanceof Error && /invalid account transition/.test(err.message)) {
    throw new ConnectError('invalid account decision', Code.FailedPrecondition);
  }
  throw err;
}

async function requireDecideRequest(
  pool: pg.Pool,
  req: {
    actorUserId: string;
    targetUserId: string;
    actorEmail: string;
    actorEmailVerified: boolean;
  },
): Promise<void> {
  requireUlid(req.actorUserId, 'actor_user_id');
  requireUlid(req.targetUserId, 'target_user_id');
  await requireAdmin(pool, req);
  if (req.actorUserId === req.targetUserId) {
    throw new ConnectError('actor cannot decide own account', Code.InvalidArgument);
  }
}

/**
 * Build the decideAccount handler.
 * @param pool - pg pool.
 * @returns the handler.
 */
export function makeDecideAccount(pool: pg.Pool) {
  return async (req: {
    actorUserId: string;
    targetUserId: string;
    actorEmail: string;
    actorEmailVerified: boolean;
    approve: boolean;
    cap: number;
  }) => {
    await requireDecideRequest(pool, req);
    try {
      await pool.query('SELECT registry.decide_account($1, $2, $3, $4)', [
        req.actorUserId,
        req.targetUserId,
        req.approve ? 'approved' : 'rejected',
        req.cap,
      ]);
    } catch (err) {
      translateDecideError(err);
    }
    return {};
  };
}
