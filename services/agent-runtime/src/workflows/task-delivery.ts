import { log, patched, proxyActivities } from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  APPROVAL_EXPIRED_ERROR,
  MAX_NOTIFY_ITEMS,
} from '@magnet/runtime-contracts';
import type { NotifyItem } from '@magnet/runtime-contracts';
import { APPROVAL_EXPIRED_TEXT, BLOCKER_TEXT } from '../delivery-types.js';
import type { ChannelTaskInput, DeliveryActivities, DigestRef } from '../delivery-types.js';

const ACTIVITY_MAX_ATTEMPTS = 5;
const DELIVERY_PATCH = 'channel-delivery-v1';
// Gates the archive read of approval prompts and blockers: older workflows never made that call.
const ARCHIVE_PATCH = 'channel-delivery-archive-v1';
// Gates fail-open of the blocker's archive read: a workflow whose read failed before this change
// replays with the old outcome (nothing sent).
const BLOCKER_ARCHIVE_OPEN_PATCH = 'channel-delivery-blocker-archive-open-v1';

const acts = proxyActivities<DeliveryActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: ACTIVITY_MAX_ATTEMPTS },
});

/**
 * Send items: immediately to the origin channel, or via the digest for proactive tasks. The digest
 * gets `refs` (ids only); its flush re-reads the content from the database.
 */
async function dispatch(
  input: ChannelTaskInput,
  items: NotifyItem[],
  refs: DigestRef[],
): Promise<void> {
  const { userId, taskId, channel } = input;
  const agentId = input.ownerAgentId;
  if (channel !== undefined) {
    await acts.deliverNotify({ userId, agentId, taskId, destination: channel, items });
  } else if (input.mode === 'proactive') {
    await acts.enqueueDigest({ userId, agentId, items: refs });
  }
}

/** Delivery failures never fail the task: log and continue. */
async function safely(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    log.warn('delivery.failed', { label, err: String(error) });
  }
}

function wantsDelivery(input: ChannelTaskInput): boolean {
  if (input.channel === undefined && input.mode !== 'proactive') return false;
  // Gate: workflows started before delivery existed replay with the old command order.
  return patched(DELIVERY_PATCH);
}

/**
 * Whether the task's thread was archived while the task ran (/archive, /rewind): it then gets no
 * approval prompt or blocker notice on a channel or in the digest, as it gets no reply (#1214). A
 * failed read throws, so the caller's `safely` sends nothing.
 */
async function threadArchived(input: ChannelTaskInput): Promise<boolean> {
  if (!patched(ARCHIVE_PATCH)) return false;
  return acts.threadArchived({ userId: input.userId, threadId: input.threadId });
}

/**
 * Like `threadArchived`, for a blocker notice: a failed read counts as not archived, so a database
 * outage does not drop the notice that tells the user the task is stuck (#1298 Low 1). A
 * notice for a thread archived during the outage is the lesser harm.
 */
async function blockerArchived(input: ChannelTaskInput): Promise<boolean> {
  if (!patched(BLOCKER_ARCHIVE_OPEN_PATCH)) return threadArchived(input);
  try {
    return await threadArchived(input);
  } catch (error) {
    log.warn('delivery.archive_check_failed', { label: 'blocker', err: String(error) });
    return false;
  }
}

/**
 * Deliver the agent reply of a channel or proactive task.
 * @param input - task input.
 * @param replyEventId - id of the agent.reply event.
 */
export async function deliverReply(input: ChannelTaskInput, replyEventId: string): Promise<void> {
  if (!wantsDelivery(input)) return;
  await safely('reply', async () => {
    const text = await acts.loadReplyText({
      userId: input.userId,
      replyEventId,
      threadId: input.threadId,
    });
    if (text === null) return;
    await dispatch(input, [{ kind: 'reply', text }], [{ kind: 'result', replyEventId }]);
  });
}

/**
 * Deliver the approval prompts a task is about to wait on.
 * @param input - task input.
 * @param approvalIds - pending approval ids.
 */
export async function deliverApprovals(input: ChannelTaskInput, approvalIds: string[]) {
  if (!wantsDelivery(input)) return;
  await safely('approval', async () => {
    if (await threadArchived(input)) return;
    for (let i = 0; i < approvalIds.length; i += MAX_NOTIFY_ITEMS) {
      const ids = approvalIds.slice(i, i + MAX_NOTIFY_ITEMS);
      const prompts = await acts.loadApprovalPrompts({ userId: input.userId, approvalIds: ids });
      const items = prompts.map((approval) => ({
        kind: 'approval' as const,
        text: `Approval needed: ${approval.summary}`,
        approval,
      }));
      const refs = prompts.map((p) => ({ kind: 'approval' as const, approvalId: p.approvalId }));
      if (items.length > 0) await dispatch(input, items, refs);
    }
  });
}

/**
 * Deliver a blocker notice for a failed task.
 * @param input - task input.
 * @param error - failure message; approval_expired gets its own text.
 */
export async function deliverBlocker(input: ChannelTaskInput, error?: string): Promise<void> {
  if (!wantsDelivery(input)) return;
  const expired = error === APPROVAL_EXPIRED_ERROR;
  const text = expired ? APPROVAL_EXPIRED_TEXT : BLOCKER_TEXT;
  const ref: DigestRef = expired ? { kind: 'blocker', approvalExpired: true } : { kind: 'blocker' };
  await safely('blocker', async () => {
    if (await blockerArchived(input)) return;
    await dispatch(input, [{ kind: 'blocker', text }], [ref]);
  });
}
