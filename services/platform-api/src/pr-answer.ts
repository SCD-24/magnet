import type { Client } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { PrChoice } from '@magnet/guard-proto';
import type { PolicyGuard } from '@magnet/guard-proto';
import type pg from 'pg';

/** What the decision route needs to store an ask-once answer. */
export interface PrAnswerDeps {
  pool: pg.Pool;
  guard: Client<typeof PolicyGuard>;
  /** NATIVE_DEVELOPMENT; the answer is ignored unless this is exactly true. */
  nativeDevelopment?: boolean | undefined;
}

interface PrRow {
  pr_stage: string | null;
  pr_ask_once: boolean;
  status: string;
  expires_at: Date;
}

const PR_SQL =
  'SELECT pr_stage, pr_ask_once, status, expires_at FROM policy.approval WHERE id = $1';

/**
 * Stores the answer to the ask-once question of an approval before its decision is sent. Only an
 * approve of the caller's own ask-once open-pull-request approval that is still pending and not
 * expired stores one (row-level security hides other users' rows); a merge, any other approval, a
 * decided or expired one, a deny and a deployment without NATIVE_DEVELOPMENT ignore the answer
 * and run no query. A refusal
 * from the Guard (`step_up_required` for auto) is thrown, so the caller sends no decision.
 * @param deps - pool and guard.
 * @param userId - authenticated caller.
 * @param approvalId - approval id from the path.
 * @param body - the decision body.
 * @param userOidcToken - the caller's bearer, relayed to the Guard.
 */
export async function storePrAnswer(
  deps: PrAnswerDeps,
  userId: string,
  approvalId: string,
  body: { approve: boolean; prAnswer?: 'ask' | 'auto' | undefined },
  userOidcToken: string,
): Promise<void> {
  if (deps.nativeDevelopment !== true) return;
  if (!body.approve || body.prAnswer === undefined) return;
  const { rows } = await withUserContext(deps.pool, userId, (c) =>
    c.query<PrRow>(PR_SQL, [approvalId]),
  );
  const row = rows[0];
  if (row?.pr_ask_once !== true || row.pr_stage !== 'open_pr') return;
  if (row.status !== 'pending' || new Date(row.expires_at).getTime() <= Date.now()) return;
  const openPr = body.prAnswer === 'auto' ? PrChoice.AUTO : PrChoice.ASK;
  await deps.guard.setPrApproval({ userOidcToken, openPr });
}
