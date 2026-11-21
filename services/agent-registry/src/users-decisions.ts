import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { requireAdmin, requireUlid } from './users-accounts.js';

/** Shown for an admin or person whose account no longer exists. */
export const DELETED_USER = 'Deleted user';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

interface DecisionRow {
  event_id: string;
  decided_at: Date;
  decision: string;
  actor_username: string | null;
  target_username: string | null;
}

/** One decision as the UserDirectory response carries it. */
export interface AccountDecisionView {
  id: string;
  decidedAt: string;
  decision: string;
  adminUsername: string;
  adminDeleted: boolean;
  personUsername: string;
  personDeleted: boolean;
}

/**
 * Map a list_account_decisions row; a NULL username (deleted user) becomes "Deleted user".
 * @param r - db row.
 * @returns the decision message.
 */
export function mapDecisionRow(r: DecisionRow): AccountDecisionView {
  return {
    id: r.event_id,
    decidedAt: r.decided_at.toISOString(),
    decision: r.decision,
    adminUsername: r.actor_username ?? DELETED_USER,
    adminDeleted: r.actor_username === null,
    personUsername: r.target_username ?? DELETED_USER,
    personDeleted: r.target_username === null,
  };
}

/**
 * Validate the page size: 0 is the default, 1 to 100 is allowed.
 * @param limit - requested page size.
 * @returns the page size to use.
 */
export function requireLimit(limit: number): number {
  if (limit === 0) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new ConnectError(`limit must be 1 to `, Code.InvalidArgument);
  }
  return limit;
}

/**
 * Build the listAccountDecisions handler: admin only, newest first, cursor = last event id.
 * One extra row is read to know whether an older page exists.
 * @param pool - pg pool.
 * @returns the handler.
 */
export function makeListAccountDecisions(pool: pg.Pool) {
  return async (req: {
    actorUserId: string;
    actorEmail: string;
    actorEmailVerified: boolean;
    limit: number;
    cursor: string;
  }) => {
    requireUlid(req.actorUserId, 'actor_user_id');
    requireAdmin(req.actorEmail, req.actorEmailVerified);
    const limit = requireLimit(req.limit);
    if (req.cursor !== '') requireUlid(req.cursor, 'cursor');
    const res = await pool.query<DecisionRow>(
      `SELECT event_id, decided_at, decision, actor_username, target_username
         FROM registry.list_account_decisions($1, $2)`,
      [limit + 1, req.cursor === '' ? null : req.cursor],
    );
    const page = res.rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      decisions: page.map(mapDecisionRow),
      nextCursor: res.rows.length > limit && last !== undefined ? last.event_id : '',
    };
  };
}
