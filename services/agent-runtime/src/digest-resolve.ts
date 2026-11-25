import { withUserContext } from '@magnet/db';
import type { NotifyItem } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { toPrompt } from './delivery-activities.js';
import type { ApprovalRow } from './delivery-activities.js';
import { APPROVAL_EXPIRED_TEXT, BLOCKER_TEXT } from './delivery-types.js';
import type { DigestRef } from './delivery-types.js';

const NOTIFY_TEXT_MAX = 8000;

/** Only this user's pending, unexpired approvals: a decided or expired one is not worth a card. */
const SELECT_PENDING_APPROVALS = `SELECT id, risk_class, action, expires_at, channel_code
  FROM policy.approval
  WHERE id::text = ANY($1::text[]) AND user_id::text = $2
    AND status = 'pending' AND expires_at > now()`;

/** Only agent.reply events of this user and agent. */
const SELECT_REPLIES = `SELECT id, payload->>'text' AS text
  FROM event_log.event
  WHERE id::text = ANY($1::text[]) AND user_id::text = $2
    AND agent_id::text = $3 AND type = 'agent.reply'`;

interface Wanted {
  replies: string[];
  approvals: string[];
}

function wanted(refs: readonly DigestRef[]): Wanted {
  const replies = new Set<string>();
  const approvals = new Set<string>();
  for (const ref of refs) {
    if (ref.kind === 'result') replies.add(ref.replyEventId);
    else if (ref.kind === 'approval') approvals.add(ref.approvalId);
  }
  return { replies: [...replies], approvals: [...approvals] };
}

function loadRows(pool: pg.Pool, userId: string, agentId: string, want: Wanted) {
  return withUserContext(pool, userId, async (c) => {
    const reply = [want.replies, userId, agentId];
    return {
      replies:
        want.replies.length === 0
          ? []
          : (await c.query<{ id: string; text: string | null }>(SELECT_REPLIES, reply)).rows,
      approvals:
        want.approvals.length === 0
          ? []
          : (await c.query<ApprovalRow>(SELECT_PENDING_APPROVALS, [want.approvals, userId])).rows,
    };
  });
}

/**
 * Turn digest refs into notify items by re-reading their content from the database for `userId`
 * (and `agentId` for replies). The refs arrive on an unauthenticated Temporal signal, so nothing
 * but ids is taken from them; a ref that is not this user's current content is dropped.
 * @param pool - database pool.
 * @param input - user, agent and the refs, in delivery order.
 */
export async function resolveDigestItems(
  pool: pg.Pool,
  input: { userId: string; agentId: string; items: readonly DigestRef[] },
): Promise<NotifyItem[]> {
  const { userId, agentId, items } = input;
  const { replies, approvals } = await loadRows(pool, userId, agentId, wanted(items));
  const replyText = new Map(replies.map((r) => [r.id, (r.text ?? '').slice(0, NOTIFY_TEXT_MAX)]));
  const approvalRow = new Map(approvals.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const out: NotifyItem[] = [];
  for (const ref of items) {
    const item = itemOf(ref, replyText, approvalRow, seen);
    if (item !== undefined) out.push(item);
  }
  return out;
}

function itemOf(
  ref: DigestRef,
  replyText: ReadonlyMap<string, string>,
  approvalRow: ReadonlyMap<string, ApprovalRow>,
  seen: Set<string>,
): NotifyItem | undefined {
  if (ref.kind === 'blocker') {
    return {
      kind: 'blocker',
      text: ref.approvalExpired === true ? APPROVAL_EXPIRED_TEXT : BLOCKER_TEXT,
    };
  }
  const id = ref.kind === 'result' ? ref.replyEventId : ref.approvalId;
  if (seen.has(id)) return undefined;
  seen.add(id);
  if (ref.kind === 'result') {
    const text = replyText.get(id);
    return text === undefined || text === '' ? undefined : { kind: 'result', text };
  }
  const row = approvalRow.get(id);
  if (row === undefined) return undefined;
  const approval = toPrompt(row);
  return { kind: 'approval', text: `Approval needed: ${approval.summary}`, approval };
}
