import { log, patched, proxyActivities } from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  APPROVAL_EXPIRED_ERROR,
  MAX_NOTIFY_ITEMS,
} from '@magnet/runtime-contracts';
import type { NotifyItem } from '@magnet/runtime-contracts';
import type { ChannelTaskInput, DeliveryActivities } from '../delivery-types.js';

const ACTIVITY_MAX_ATTEMPTS = 5;
const DELIVERY_PATCH = 'channel-delivery-v1';
const BLOCKER_TEXT = 'I could not complete this task.';
const APPROVAL_EXPIRED_TEXT =
  'I could not complete this task: an approval expired before it was answered.';

const acts = proxyActivities<DeliveryActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: ACTIVITY_MAX_ATTEMPTS },
});

/** Send items: immediately to the origin channel, or via the digest for proactive tasks. */
async function dispatch(input: ChannelTaskInput, items: NotifyItem[]): Promise<void> {
  const { userId, taskId, channel } = input;
  const agentId = input.ownerAgentId;
  if (channel !== undefined) {
    await acts.deliverNotify({ userId, agentId, taskId, destination: channel, items });
  } else if (input.mode === 'proactive') {
    const digestItems = items.map((i) =>
      i.kind === 'reply' ? { ...i, kind: 'result' as const } : i,
    );
    await acts.enqueueDigest({ userId, agentId, items: digestItems });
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
 * Deliver the agent reply of a channel or proactive task.
 * @param input - task input.
 * @param replyEventId - id of the agent.reply event.
 */
export async function deliverReply(input: ChannelTaskInput, replyEventId: string): Promise<void> {
  if (!wantsDelivery(input)) return;
  await safely('reply', async () => {
    const text = await acts.loadReplyText({ userId: input.userId, replyEventId });
    await dispatch(input, [{ kind: 'reply', text }]);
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
    for (let i = 0; i < approvalIds.length; i += MAX_NOTIFY_ITEMS) {
      const ids = approvalIds.slice(i, i + MAX_NOTIFY_ITEMS);
      const prompts = await acts.loadApprovalPrompts({ userId: input.userId, approvalIds: ids });
      const items = prompts.map((approval) => ({
        kind: 'approval' as const,
        text: `Approval needed: ${approval.summary}`,
        approval,
      }));
      if (items.length > 0) await dispatch(input, items);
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
  const text = error === APPROVAL_EXPIRED_ERROR ? APPROVAL_EXPIRED_TEXT : BLOCKER_TEXT;
  await safely('blocker', () => dispatch(input, [{ kind: 'blocker', text }]));
}
