import { z } from 'zod';
import { ulid } from './ulid.js';

export const AGENT_REPLY_VIA_WORK_ITEM_NOTICE = 'work_item_notice';

export const WORK_ITEM_NOTICE_SCOPES = ['item', 'recipient'] as const;

export type WorkItemNoticeScope = (typeof WORK_ITEM_NOTICE_SCOPES)[number];

export const WORK_ITEM_NOTICE_KEY_MAX = 128;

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

export type WorkItemNotice = z.infer<typeof workItemNoticeSchema>;

export const workItemNoticeReplyPayloadSchema = z.strictObject({
  threadId: ulid,
  agentId: ulid,
  text: z.string().min(1),
  via: z.literal(AGENT_REPLY_VIA_WORK_ITEM_NOTICE),
  notice: workItemNoticeSchema,
});

export type WorkItemNoticeReplyPayload = z.infer<typeof workItemNoticeReplyPayloadSchema>;
