import type { WorkItemNoticeScope, WorkItemWakeLimits } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { encodeTime } from 'ulid';

const MS_PER_HOUR = 3_600_000;
const ULID_RANDOM_CHARS = 16;
const ULID_TIME_CHARS = 10;

const TRANSITION_EVENT_TYPE = 'work_item.transitioned';

const COUNT_ITEM = `SELECT count(*)::int AS n
  FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.user_id = $1 AND t.work_item_id = $2 AND t.id > $3
    AND e.type = '${TRANSITION_EVENT_TYPE}'
    AND NOT (t.source_event_id = $4 AND t.owner_agent_id = $5)`;

const COUNT_RECIPIENT = `SELECT count(*)::int AS n
  FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.user_id = $1 AND t.owner_agent_id = $2 AND t.work_item_id IS NOT NULL AND t.id > $3
    AND e.type = '${TRANSITION_EVENT_TYPE}'
    AND t.source_event_id <> $4`;

const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

export interface WorkItemWakeCounts {
  item: number;
  recipient: number;
}

export type WorkItemBudgetDecision =
  | { allowed: true; counts: WorkItemWakeCounts }
  | { allowed: false; scope: WorkItemNoticeScope; counts: WorkItemWakeCounts };

export interface WorkItemWakeRequest {
  userId: string;
  itemId: string;
  recipientAgentId: string;
  sourceEventId: string;
}

export function windowStartId(nowMs: number, windowHours: number): string {
  const startMs = nowMs - windowHours * MS_PER_HOUR;
  return encodeTime(Math.max(startMs, 0), ULID_TIME_CHARS) + '0'.repeat(ULID_RANDOM_CHARS);
}

export function wakeBudgetDecision(
  counts: WorkItemWakeCounts,
  limits: Pick<WorkItemWakeLimits, 'maxWakesPerItem' | 'maxWakesPerRecipient'>,
): WorkItemBudgetDecision {
  if (limits.maxWakesPerItem > 0 && counts.item >= limits.maxWakesPerItem) {
    return { allowed: false, scope: 'item', counts };
  }
  if (limits.maxWakesPerRecipient > 0 && counts.recipient >= limits.maxWakesPerRecipient) {
    return { allowed: false, scope: 'recipient', counts };
  }
  return { allowed: true, counts };
}

export async function countWorkItemWakes(
  c: pg.PoolClient,
  request: WorkItemWakeRequest,
  windowStart: string,
): Promise<WorkItemWakeCounts> {
  const { userId, itemId, recipientAgentId, sourceEventId } = request;
  const item = await c.query<{ n: number }>(COUNT_ITEM, [
    userId,
    itemId,
    windowStart,
    sourceEventId,
    recipientAgentId,
  ]);
  const recipient = await c.query<{ n: number }>(COUNT_RECIPIENT, [
    userId,
    recipientAgentId,
    windowStart,
    sourceEventId,
  ]);
  return { item: item.rows[0]?.n ?? 0, recipient: recipient.rows[0]?.n ?? 0 };
}

export async function checkWorkItemWakeBudget(
  c: pg.PoolClient,
  request: WorkItemWakeRequest,
  limits: WorkItemWakeLimits,
  nowMs: number = Date.now(),
): Promise<WorkItemBudgetDecision> {
  if (limits.maxWakesPerItem === 0 && limits.maxWakesPerRecipient === 0) {
    return { allowed: true, counts: { item: 0, recipient: 0 } };
  }
  await c.query(LOCK, [`work_item_wakes:${request.userId}:${request.itemId}`]);
  await c.query(LOCK, [`work_item_recipient_wakes:${request.userId}:${request.recipientAgentId}`]);
  const counts = await countWorkItemWakes(c, request, windowStartId(nowMs, limits.wakeWindowHours));
  return wakeBudgetDecision(counts, limits);
}
