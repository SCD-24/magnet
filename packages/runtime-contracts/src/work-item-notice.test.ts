import { describe, expect, it } from 'vitest';
import {
  AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
  workItemNoticeReplyPayloadSchema,
  workItemNoticeSchema,
} from './work-item-notice.js';

const ITEM = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

const notice = {
  itemId: ITEM,
  scope: 'item',
  noticeKey: `:item`,
  counts: { item: 12, itemLimit: 12, recipient: 1, recipientLimit: 6, windowHours: 24 },
};

const reply = {
  threadId: THREAD,
  agentId: AGENT,
  text: 'Work item reached its wake limit.',
  via: AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
  notice,
};

describe('work-item notice payload', () => {
  it('names the via the runtime insert policy and the readers match on', () => {
    expect(AGENT_REPLY_VIA_WORK_ITEM_NOTICE).toBe('work_item_notice');
  });

  it('parses a notice and its reply payload', () => {
    expect(workItemNoticeSchema.parse(notice)).toEqual(notice);
    expect(workItemNoticeReplyPayloadSchema.parse(reply)).toEqual(reply);
  });

  it('carries no task: a taskId, a title or any other key is refused', () => {
    expect(workItemNoticeReplyPayloadSchema.safeParse({ ...reply, taskId: THREAD }).success).toBe(
      false,
    );
    expect(workItemNoticeSchema.safeParse({ ...notice, title: 'x' }).success).toBe(false);
    expect(workItemNoticeReplyPayloadSchema.safeParse({ ...reply, via: undefined }).success).toBe(
      false,
    );
  });

  it('refuses an unknown scope, a bad id and an oversized key', () => {
    expect(workItemNoticeSchema.safeParse({ ...notice, scope: 'user' }).success).toBe(false);
    expect(workItemNoticeSchema.safeParse({ ...notice, itemId: 'nope' }).success).toBe(false);
    expect(workItemNoticeSchema.safeParse({ ...notice, noticeKey: 'k'.repeat(129) }).success).toBe(
      false,
    );
  });
});
