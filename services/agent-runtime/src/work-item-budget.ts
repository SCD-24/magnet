import type { WorkItemNoticeScope, WorkItemWakeLimits } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { encodeTime } from 'ulid';

const MS_PER_HOUR = 3_600_000;
/** Width of the random part of a ULID: the lowest id of a millisecond is all zeros there. */
const ULID_RANDOM_CHARS = 16;
const ULID_TIME_CHARS = 10;

/** The event type a work-item wake task is created from. */
const TRANSITION_EVENT_TYPE = 'work_item.transitioned';

/*
 * A wake task is a runtime.task whose source event is a work_item.transitioned event. The task that
 * created the item is bound to it too (work_item_id, migration 0261) but its source event is the
 * message that woke it, so the join on the event type leaves it out: it is no wake. The task the
 * check is for (the recipient's task for event $4) is left out as well, so a replayed event never
 * counts its own wake against itself. Task ids are ULIDs, so the window is an id range.
 */
const COUNT_ITEM = `SELECT count(*)::int AS n
  FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.user_id = $1 AND t.work_item_id = $2 AND t.id > $3
    AND e.type = '${TRANSITION_EVENT_TYPE}'
    AND NOT (t.source_event_id = $4 AND t.owner_agent_id = $5)`;

// work_item_id IS NOT NULL repeats the predicate of task_work_item_owner_idx (migration 0265).
const COUNT_RECIPIENT = `SELECT count(*)::int AS n
  FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.user_id = $1 AND t.owner_agent_id = $2 AND t.work_item_id IS NOT NULL AND t.id > $3
    AND e.type = '${TRANSITION_EVENT_TYPE}'
    AND t.source_event_id <> $4`;

const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/** The wake counts inside the window, not counting the wake being decided. */
export interface WorkItemWakeCounts {
  /** Wake tasks all recipients of the item got. */
  item: number;
  /** Wake tasks the recipient got from any work item. */
  recipient: number;
}

/** What the budget says about one more wake. */
export type WorkItemBudgetDecision =
  | { allowed: true; counts: WorkItemWakeCounts }
  | { allowed: false; scope: WorkItemNoticeScope; counts: WorkItemWakeCounts };

/** The wake the budget is asked about. */
export interface WorkItemWakeRequest {
  userId: string;
  itemId: string;
  /** The agent that would be woken. */
  recipientAgentId: string;
  /** The work_item.transitioned event that would wake it. */
  sourceEventId: string;
}

/**
 * The lowest task or event id inside the rolling window that ends now. ULIDs sort by their
 * millisecond, so ids newer than this one were created inside the window.
 * @param nowMs - the current time in milliseconds.
 * @param windowHours - length of the window.
 */
export function windowStartId(nowMs: number, windowHours: number): string {
  const startMs = nowMs - windowHours * MS_PER_HOUR;
  return encodeTime(Math.max(startMs, 0), ULID_TIME_CHARS) + '0'.repeat(ULID_RANDOM_CHARS);
}

/**
 * The budget policy: one more wake is allowed while the item has fewer than its cap and the
 * recipient fewer than theirs. The item cap is named first when both are reached. A cap of 0 means
 * no cap: that scope never refuses.
 * @param counts - wakes already inside the window.
 * @param limits - the caps (workItemWakeLimits).
 */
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

/**
 * Count the wake tasks of an item and of a recipient inside the window.
 * @param c - client inside the user's context transaction.
 * @param request - the wake being decided; its own task, if it exists, is not counted.
 * @param windowStart - lowest id inside the window (windowStartId).
 */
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

/**
 * Decide whether one more work-item wake is inside the budget. The caller creates the wake task
 * in the same transaction: the check holds transaction-scoped advisory locks on the item and then
 * on the recipient (always in that order, so two checks cannot deadlock), so two wakes of one item
 * cannot both read the last free slot of the item, nor two items both read the last free slot of
 * one recipient. The locks are released when that transaction ends. A replay of the event that already created the recipient's task is decided as
 * it was the first time, because that task does not count against itself. With both caps at 0 (no
 * cap, the default) nothing is locked or counted and the wake is allowed.
 * @param c - client inside the user's context transaction (withUserContext).
 * @param request - the wake being decided.
 * @param limits - the caps from configuration (workItemWakeLimits).
 * @param nowMs - the current time in milliseconds.
 */
export async function checkWorkItemWakeBudget(
  c: pg.PoolClient,
  request: WorkItemWakeRequest,
  limits: WorkItemWakeLimits,
  nowMs: number = Date.now(),
): Promise<WorkItemBudgetDecision> {
  if (limits.maxWakesPerItem === 0 && limits.maxWakesPerRecipient === 0) {
    return { allowed: true, counts: { item: 0, recipient: 0 } };
  }
  // Fixed order: item lock first, recipient lock second.
  await c.query(LOCK, [`work_item_wakes:${request.userId}:${request.itemId}`]);
  await c.query(LOCK, [`work_item_recipient_wakes:${request.userId}:${request.recipientAgentId}`]);
  const counts = await countWorkItemWakes(c, request, windowStartId(nowMs, limits.wakeWindowHours));
  return wakeBudgetDecision(counts, limits);
}
