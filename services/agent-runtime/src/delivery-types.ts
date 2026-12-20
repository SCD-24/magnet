import type {
  ChannelOrigin,
  NotifyItem,
  NotifyRequest,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';

export type ChannelTaskInput = TaskWorkflowInput & { channel?: ChannelOrigin };

export const DIGEST_SIGNAL = 'digestRefs';

export const BLOCKER_TEXT = 'I could not complete this task.';
export const APPROVAL_EXPIRED_TEXT =
  'I could not complete this task: an approval expired before it was answered.';

export type DigestRef =
  | { kind: 'result'; replyEventId: string }
  | { kind: 'approval'; approvalId: string }
  | { kind: 'blocker'; approvalExpired?: boolean };

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function isDigestRef(value: unknown): value is DigestRef {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  const keys = Object.keys(r);
  const only = (...allowed: string[]): boolean => keys.every((k) => allowed.includes(k));
  const isId = (v: unknown): boolean => typeof v === 'string' && ULID_RE.test(v);
  if (r['kind'] === 'result') return only('kind', 'replyEventId') && isId(r['replyEventId']);
  if (r['kind'] === 'approval') return only('kind', 'approvalId') && isId(r['approvalId']);
  if (r['kind'] !== 'blocker' || !only('kind', 'approvalExpired')) return false;
  return r['approvalExpired'] === undefined || typeof r['approvalExpired'] === 'boolean';
}

export function digestWorkflowId(userId: string, agentId: string): string {
  return `digest:${userId}:${agentId}`;
}

export type ApprovalPrompt = NonNullable<NotifyItem['approval']>;

export interface NotificationRoute {
  destination?: ChannelOrigin;
  quietStartMin?: number;
  quietEndMin?: number;
  timezone: string;
  batchWindowSecs: number;
}

export interface DeliveryResult {
  delivered: boolean;
}

export interface DeliveryActivities {
  deliverNotify(req: NotifyRequest): Promise<DeliveryResult>;
  loadReplyText(input: {
    userId: string;
    replyEventId: string;
    threadId?: string;
  }): Promise<string | null>;
  loadApprovalPrompts(input: { userId: string; approvalIds: string[] }): Promise<ApprovalPrompt[]>;
  threadArchived(input: { userId: string; threadId: string }): Promise<boolean>;
  resolveDigestItems(input: {
    userId: string;
    agentId: string;
    items: DigestRef[];
  }): Promise<NotifyItem[]>;
  getNotificationRoute(input: { userId: string; agentId: string }): Promise<NotificationRoute>;
  computeQuietDelay(input: {
    nowMs: number;
    window: Pick<NotificationRoute, 'quietStartMin' | 'quietEndMin' | 'timezone'>;
  }): Promise<number>;
  enqueueDigest(input: {
    userId: string;
    agentId: string;
    items: DigestRef[];
  }): Promise<DeliveryResult>;
}
