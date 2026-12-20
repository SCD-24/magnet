import type { Client } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { PrChoice } from '@magnet/guard-proto';
import type { PolicyGuard } from '@magnet/guard-proto';
import type pg from 'pg';

export interface PrAnswerDeps {
  pool: pg.Pool;
  guard: Client<typeof PolicyGuard>;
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
