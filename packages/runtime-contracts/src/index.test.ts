import { describe, expect, it } from 'vitest';
import { messageReceivedSchema, workflowIdFor } from './index.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('workflowIdFor', () => {
  it('is deterministic and prefixed', () => {
    expect(workflowIdFor('abc')).toBe('task-abc');
    expect(workflowIdFor('abc')).toBe(workflowIdFor('abc'));
  });
});

describe('messageReceivedSchema', () => {
  it('trims text and defaults mentions', () => {
    const out = messageReceivedSchema.parse({ threadId: ULID, text: '  hi  ' });
    expect(out.text).toBe('hi');
    expect(out.mentions).toEqual([]);
  });

  it('accepts a target agent ULID', () => {
    expect(
      messageReceivedSchema.parse({ threadId: ULID, text: 'x', targetAgentId: ULID }).targetAgentId,
    ).toBe(ULID);
  });

  it('rejects empty, oversize and bad ids', () => {
    expect(messageReceivedSchema.safeParse({ threadId: ULID, text: '   ' }).success).toBe(false);
    expect(messageReceivedSchema.safeParse({ threadId: ULID, text: 'a'.repeat(8001) }).success).toBe(
      false,
    );
    expect(messageReceivedSchema.safeParse({ threadId: 'nope', text: 'x' }).success).toBe(false);
    expect(
      messageReceivedSchema.safeParse({ threadId: ULID, text: 'x', targetAgentId: 'bad' }).success,
    ).toBe(false);
  });
});
