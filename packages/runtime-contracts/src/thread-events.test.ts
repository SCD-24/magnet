import { describe, expect, it } from 'vitest';
import {
  EVENT_TYPES,
  INTERNAL_EVENT_TYPES,
  messageReceivedSchema,
  threadCompactedPayloadSchema,
  threadComputerRestartedPayloadSchema,
  threadCompactRequestedPayloadSchema,
} from './index.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('thread compaction contract', () => {
  const compacted = { threadId: ULID, summaryUntil: '2026-01-01T00:00:00.000Z', turnCount: 4 };

  it('registers both event types as internal', () => {
    expect(EVENT_TYPES.threadCompactRequested).toBe('thread.compact_requested');
    expect(EVENT_TYPES.threadCompacted).toBe('thread.compacted');
    expect(INTERNAL_EVENT_TYPES.has('thread.compact_requested')).toBe(true);
    expect(INTERNAL_EVENT_TYPES.has('thread.compacted')).toBe(true);
  });

  it('parses a request with and without an agent', () => {
    for (const payload of [{ threadId: ULID }, { threadId: ULID, agentId: ULID }]) {
      expect(threadCompactRequestedPayloadSchema.parse(payload)).toEqual(payload);
    }
    expect(threadCompactRequestedPayloadSchema.safeParse({ agentId: ULID }).success).toBe(false);
  });

  it('round-trips a compacted payload', () => {
    expect(threadCompactedPayloadSchema.parse(compacted)).toEqual(compacted);
  });

  it.each([[true], [false], [undefined]])('accepts tainted %s', (tainted) => {
    const parsed = threadCompactedPayloadSchema.parse({ ...compacted, tainted });
    expect(parsed.tainted).toBe(tainted);
  });

  it.each([
    ['a non-ULID thread', { threadId: 't' }],
    ['a bad time', { summaryUntil: 'yesterday' }],
    ['a negative turn count', { turnCount: -1 }],
    ['a fractional turn count', { turnCount: 1.5 }],
    ['a non-boolean tainted flag', { tainted: 'yes' }],
  ])('rejects a compacted payload with %s', (_name, patch) => {
    expect(threadCompactedPayloadSchema.safeParse({ ...compacted, ...patch }).success).toBe(false);
  });
});

describe('message.received side flag', () => {
  const message = { threadId: ULID, text: 'hi' };

  it('keeps side when sent and leaves it unset otherwise', () => {
    expect(messageReceivedSchema.parse({ ...message, side: true }).side).toBe(true);
    expect(messageReceivedSchema.parse(message)).not.toHaveProperty('side');
    expect(messageReceivedSchema.safeParse({ ...message, side: 'yes' }).success).toBe(false);
  });
});

describe('thread.computer_restarted contract', () => {
  const restarted = { threadId: ULID, kind: 'fallback', sourceEventId: ULID };

  it('registers the type as internal', () => {
    expect(EVENT_TYPES.threadComputerRestarted).toBe('thread.computer_restarted');
    expect(INTERNAL_EVENT_TYPES.has('thread.computer_restarted')).toBe(true);
  });

  it.each(['fallback', 'routine'])('round-trips kind %s', (kind) => {
    const payload = { ...restarted, kind };
    expect(threadComputerRestartedPayloadSchema.parse(payload)).toEqual(payload);
  });

  it.each([
    ['an unknown kind', { kind: 'other' }],
    ['a non-ULID thread', { threadId: 't' }],
    ['a non-ULID source event', { sourceEventId: 'e' }],
    ['an extra field', { text: 'hello' }],
  ])('rejects a payload with %s', (_name, patch) => {
    expect(threadComputerRestartedPayloadSchema.safeParse({ ...restarted, ...patch }).success).toBe(
      false,
    );
  });
});
