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
const ARCHIVE_PATCH = 'channel-delivery-archive-v1';
const BLOCKER_ARCHIVE_OPEN_PATCH = 'channel-delivery-blocker-archive-open-v1';

const acts = proxyActivities<DeliveryActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: ACTIVITY_MAX_ATTEMPTS },
});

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

async function safely(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    log.warn('delivery.failed', { label, err: String(error) });
  }
}

function wantsDelivery(input: ChannelTaskInput): boolean {
  if (input.channel === undefined && input.mode !== 'proactive') return false;
  return patched(DELIVERY_PATCH);
}

async function threadArchived(input: ChannelTaskInput): Promise<boolean> {
  if (!patched(ARCHIVE_PATCH)) return false;
  return acts.threadArchived({ userId: input.userId, threadId: input.threadId });
}

async function blockerArchived(input: ChannelTaskInput): Promise<boolean> {
  if (!patched(BLOCKER_ARCHIVE_OPEN_PATCH)) return threadArchived(input);
  try {
    return await threadArchived(input);
  } catch (error) {
    log.warn('delivery.archive_check_failed', { label: 'blocker', err: String(error) });
    return false;
  }
}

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
