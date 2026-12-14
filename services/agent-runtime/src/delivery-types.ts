import type {
  ChannelOrigin,
  NotifyItem,
  NotifyRequest,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';

/** Workflow input: the contract input plus the originating channel of a channel message. */
export type ChannelTaskInput = TaskWorkflowInput & { channel?: ChannelOrigin };

/**
 * Signal carrying item references to the digest workflow. The name changed with the payload
 * (references, not rendered items), so an old sender or an old buffer never meets the new handler.
 */
export const DIGEST_SIGNAL = 'digestRefs';

/** Fixed text of a blocker notice. */
export const BLOCKER_TEXT = 'I could not complete this task.';
/** Fixed text of the blocker notice for an expired approval. */
export const APPROVAL_EXPIRED_TEXT =
  'I could not complete this task: an approval expired before it was answered.';

/**
 * One digest entry: ids only, never rendered text or links. The digest signal can be sent by any
 * workload that reaches Temporal, so the flush re-reads the content from the database.
 */
export type DigestRef =
  | { kind: 'result'; replyEventId: string }
  | { kind: 'approval'; approvalId: string }
  | { kind: 'blocker'; approvalExpired?: boolean };

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Whether a signal payload entry is a well-formed {@link DigestRef}. Runs inside the workflow, so
 * it is plain code (no schema library) and deterministic.
 * @param value - entry of an untrusted signal payload.
 */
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
  /**
   * The text of an agent.reply of this user. `null` when `threadId` is given and that thread is
   * archived: the reply is not delivered. `threadId` is optional so a workflow started before it
   * was passed (replay) still works.
   */
  loadReplyText(input: {
    userId: string;
    replyEventId: string;
    threadId?: string;
  }): Promise<string | null>;
  loadApprovalPrompts(input: { userId: string; approvalIds: string[] }): Promise<ApprovalPrompt[]>;
  /**
   * Whether the thread is archived (/archive, /rewind, or an archived room), read when an approval
   * prompt or a blocker notice is about to be sent. The workflow asks only behind its
   * `channel-delivery-archive-v1` patch, so a workflow that started before it replays unchanged.
   */
  threadArchived(input: { userId: string; threadId: string }): Promise<boolean>;
  /** Re-read the content of digest refs from the database: only this user's and agent's. */
  resolveDigestItems(input: {
    userId: string;
    agentId: string;
    items: DigestRef[];
  }): Promise<NotifyItem[]>;
  getNotificationRoute(input: { userId: string; agentId: string }): Promise<NotificationRoute>;
  /**
   * Compute quiet-hours delay outside the workflow isolate so ICU/tzdata updates cannot cause
   * Temporal replay non-determinism.
   */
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
