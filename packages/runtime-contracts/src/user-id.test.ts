import { describe, expect, it } from 'vitest';
import { channelMessageRequestSchema, notifyRequestSchema } from './index.js';
import { userUlid } from './ulid.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SYSTEM = '00000000000000000000000000';
const channel = { kind: 'sms', conversationRef: '+1', externalUserId: '+1' };

describe('system user id', () => {
  it('Q4: userUlid rejects the system id and accepts a normal ULID', () => {
    expect(userUlid.safeParse(SYSTEM).success).toBe(false);
    expect(userUlid.safeParse(ULID).success).toBe(true);
  });

  it('Q4: channel message and notify requests reject the system user id', () => {
    const msg = { threadId: ULID, text: 'hi', channel };
    expect(channelMessageRequestSchema.safeParse({ ...msg, userId: SYSTEM }).success).toBe(false);
    expect(channelMessageRequestSchema.safeParse({ ...msg, userId: ULID }).success).toBe(true);
    const note = { agentId: ULID, destination: channel, items: [{ kind: 'reply', text: 'hi' }] };
    expect(notifyRequestSchema.safeParse({ ...note, userId: SYSTEM }).success).toBe(false);
    expect(notifyRequestSchema.safeParse({ ...note, userId: ULID }).success).toBe(true);
  });
});
