import type {
  ChannelOrigin,
  NotifyItem,
  NotifyRequest,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';

/** Workflow input: the contract input plus the originating channel of a channel message. */
export type ChannelTaskInput = TaskWorkflowInput & { channel?: ChannelOrigin };

/** Signal carrying notification items to the digest workflow. */
export const DIGEST_SIGNAL = 'digestItems';

/**
 * Deterministic id of the digest workflow of one user and agent.
 * @param userId - tenant id.
 * @param agentId - agent id.
 */
export function digestWorkflowId(userId: string, agentId: string): string {
  return `digest:${userId}:${agentId}`;
}

/** Approval prompt as carried on a notify item. */
export type ApprovalPrompt = NonNullable<NotifyItem['approval']>;

/** Where and when to notify a user about an agent. */
export interface NotificationRoute {
  destination?: ChannelOrigin;
  quietStartMin?: number;
  quietEndMin?: number;
  timezone: string;
  batchWindowSecs: number;
}

/** Result of a delivery activity; false when delivery is disabled. */
export interface DeliveryResult {
  delivered: boolean;
}

/** Delivery activities served on the agent-runtime task queue. */
export interface DeliveryActivities {
  deliverNotify(req: NotifyRequest): Promise<DeliveryResult>;
  loadReplyText(input: { userId: string; replyEventId: string }): Promise<string>;
  loadApprovalPrompts(input: { userId: string; approvalIds: string[] }): Promise<ApprovalPrompt[]>;
  getNotificationRoute(input: { userId: string; agentId: string }): Promise<NotificationRoute>;
  enqueueDigest(input: {
    userId: string;
    agentId: string;
    items: NotifyItem[];
  }): Promise<DeliveryResult>;
}
