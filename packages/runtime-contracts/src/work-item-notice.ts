import { z } from 'zod';
import { ulid } from './ulid.js';

/**
 * `via` of an agent.reply that is the runtime's budget notice for a work item (ADR 0003): a fixed
 * text written by agent-runtime as the item's owner, with no task. It never wakes other agents and
 * is not any task's answer.
 */
export const AGENT_REPLY_VIA_WORK_ITEM_NOTICE = 'work_item_notice';

/** Which cap a work-item budget notice reports. */
export const WORK_ITEM_NOTICE_SCOPES = ['item', 'recipient'] as const;

/** The kind of cap a work-item budget notice reports: `item` or `recipient`. */
export type WorkItemNoticeScope = (typeof WORK_ITEM_NOTICE_SCOPES)[number];

/** Longest `noticeKey` the notice carries. */
export const WORK_ITEM_NOTICE_KEY_MAX = 128;

/**
 * The `notice` object of a work_item_notice agent.reply: ids, a scope and counts, never text an
 * agent wrote. `noticeKey` names what the notice is about (item and scope, and the recipient for a
 * recipient cap) so the runtime writes it once per window.
 */
export const workItemNoticeSchema = z.strictObject({
  itemId: ulid,
  scope: z.enum(WORK_ITEM_NOTICE_SCOPES),
  noticeKey: z.string().min(1).max(WORK_ITEM_NOTICE_KEY_MAX),
  counts: z.strictObject({
    item: z.number().int().min(0),
    itemLimit: z.number().int().min(1),
    recipient: z.number().int().min(0),
    recipientLimit: z.number().int().min(1),
    windowHours: z.number().int().min(1),
  }),
});

/** The `notice` object of a work_item_notice agent.reply. */
export type WorkItemNotice = z.infer<typeof workItemNoticeSchema>;

/**
 * Payload of a work_item_notice agent.reply. It has no taskId: no task wrote it, so no task is
 * answered or closed by it. The schema is strict: a key it does not name fails the parse.
 */
export const workItemNoticeReplyPayloadSchema = z.strictObject({
  threadId: ulid,
  agentId: ulid,
  text: z.string().min(1),
  via: z.literal(AGENT_REPLY_VIA_WORK_ITEM_NOTICE),
  notice: workItemNoticeSchema,
});

/** Payload of a work_item_notice agent.reply. */
export type WorkItemNoticeReplyPayload = z.infer<typeof workItemNoticeReplyPayloadSchema>;
