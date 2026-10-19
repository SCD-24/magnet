import { describe, expect, it } from 'vitest';
import {
  APPROVAL_RESOLVED_SIGNAL,
  CONTROL_HELD_REASON,
  CONTROL_RELEASED_SIGNAL,
  controlChangedSchema,
  APPROVAL_WAIT_MS,
  EVENT_TYPES,
  INTERNAL_EVENT_TYPES,
  MAX_APPROVAL_WAITS,
  AGENT_MESSAGE_DROP_REASONS,
  DEFAULT_AGENT_MESSAGE_LIMITS,
  agentMessageDroppedPayloadSchema,
  agentMessageEventPayloadSchema,
  agentMessageSchema,
  approvalResolvedSignalSchema,
  stepStateSchema,
  messageReceivedSchema,
  channelMessageRequestSchema,
  notifyRequestSchema,
  workflowIdFor,
  type TaskCompletedPayload,
  TASK_FAILURE_CODES,
  taskFailedPayloadSchema,
  type TaskFailedPayload,
} from './index.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('workflowIdFor', () => {
  it('is deterministic and prefixed', () => {
    expect(workflowIdFor('abc')).toBe('task-abc');
    expect(workflowIdFor('abc')).toBe(workflowIdFor('abc'));
  });
});

describe('control contracts', () => {
  it('exposes the control signal and parses a control_changed payload', () => {
    expect(CONTROL_RELEASED_SIGNAL).toBe('controlReleased');
    expect(CONTROL_HELD_REASON).toBe('control_held_by_user');
    const ok = controlChangedSchema.safeParse({ agent_id: 'A', from: 'user', to: 'agent', x: 1 });
    expect(ok.success).toBe(true);
    expect(controlChangedSchema.safeParse({ from: 'user', to: 'agent' }).success).toBe(false);
  });
});

describe('approval contracts', () => {
  it('exposes constants', () => {
    expect(EVENT_TYPES.approvalRequested).toBe('approval.requested');
    expect(EVENT_TYPES.approvalDecided).toBe('approval.decided');
    expect(APPROVAL_RESOLVED_SIGNAL).toBe('approvalResolved');
    expect(APPROVAL_WAIT_MS).toBe(86_400_000);
    expect(MAX_APPROVAL_WAITS).toBe(8);
  });

  it('parses the signal payload', () => {
    expect(approvalResolvedSignalSchema.parse({ approvalId: 'a', approved: true })).toEqual({
      approvalId: 'a',
      approved: true,
    });
    expect(approvalResolvedSignalSchema.safeParse({ approvalId: 'a' }).success).toBe(false);
  });

  it('round-trips StepState through JSON', () => {
    const state = {
      messages: [
        { role: 'user', blocks: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          blocks: [{ type: 'tool_use', id: 't1', name: 'x', input: { a: 1 } }],
        },
        {
          role: 'user',
          blocks: [{ type: 'tool_result', toolUseId: 't1', content: 'ok', isError: false }],
        },
      ],
      pending: [{ toolUseId: 't1', modelName: 'x', input: { a: 1 }, requestId: 'r' }],
    };
    const parsed = stepStateSchema.parse(JSON.parse(JSON.stringify(state)));
    expect(parsed).toEqual(state);
    expect(
      stepStateSchema.safeParse({ messages: [{ role: 'bot', blocks: [] }], pending: [] }).success,
    ).toBe(false);
  });

  it('round-trips StepState usage through JSON and validates it strictly', () => {
    const usage = {
      model: 'm',
      provider: 'p',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 2,
      costUsdMicros: 1234,
      pricingKnown: true,
      fallbackFrom: 'a:b',
    };
    const withUsage = (u: unknown) => ({ messages: [], pending: [], usage: u });
    const parsed = stepStateSchema.parse(JSON.parse(JSON.stringify(withUsage(usage))));
    expect(parsed.usage).toEqual(usage);
    const minimal = { ...usage, costUsdMicros: undefined, pricingKnown: undefined };
    delete minimal.costUsdMicros;
    delete minimal.pricingKnown;
    delete (minimal as { fallbackFrom?: string }).fallbackFrom;
    expect(stepStateSchema.safeParse(withUsage(minimal)).success).toBe(true);
    expect(stepStateSchema.safeParse({ messages: [], pending: [] }).success).toBe(true);
    expect(stepStateSchema.safeParse(withUsage({ ...usage, costUsdMicros: 1n })).success).toBe(
      false,
    );
    expect(stepStateSchema.safeParse(withUsage({ ...usage, inputTokens: -1 })).success).toBe(false);
    expect(stepStateSchema.safeParse(withUsage({ ...usage, outputTokens: 1.5 })).success).toBe(
      false,
    );
    expect(stepStateSchema.safeParse(withUsage({ ...usage, extra: 1 })).success).toBe(false);
  });

  it('accepts optional calls and byModel on StepState usage and validates them strictly', () => {
    const entry = {
      provider: 'p',
      model: 'm',
      calls: 2,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsdMicros: 7,
      pricingKnown: true,
    };
    const usage = {
      model: 'm',
      provider: 'p',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      calls: 2,
      byModel: [entry],
    };
    const withUsage = (u: unknown) => ({ messages: [], pending: [], usage: u });
    const parsed = stepStateSchema.parse(JSON.parse(JSON.stringify(withUsage(usage))));
    expect(parsed.usage).toEqual(usage);
    const { calls, byModel, ...legacy } = usage;
    expect(calls).toBe(2);
    expect(byModel).toHaveLength(1);
    expect(stepStateSchema.safeParse(withUsage(legacy)).success).toBe(true);
    const { costUsdMicros, pricingKnown, ...unpriced } = entry;
    expect(costUsdMicros).toBe(7);
    expect(pricingKnown).toBe(true);
    expect(stepStateSchema.safeParse(withUsage({ ...usage, byModel: [unpriced] })).success).toBe(
      true,
    );
    const bad = (e: unknown) => withUsage({ ...usage, byModel: [e] });
    expect(stepStateSchema.safeParse(bad({ ...entry, extra: 1 })).success).toBe(false);
    expect(stepStateSchema.safeParse(bad({ ...entry, calls: -1 })).success).toBe(false);
    expect(stepStateSchema.safeParse(bad({ ...entry, costUsdMicros: 1n })).success).toBe(false);
    expect(stepStateSchema.safeParse(withUsage({ ...usage, calls: 1.5 })).success).toBe(false);
  });

  it('rejects tool inputs that are not JSON values', () => {
    const pending = (input: unknown) => ({
      messages: [],
      pending: [{ toolUseId: 't', modelName: 'm', input, requestId: 'r' }],
    });
    expect(stepStateSchema.safeParse(pending({ a: [1, 'x', null, true] })).success).toBe(true);
    expect(stepStateSchema.safeParse(pending(1n)).success).toBe(false);
    expect(stepStateSchema.safeParse(pending({ a: undefined })).success).toBe(false);
    expect(stepStateSchema.safeParse(pending(Number.NaN)).success).toBe(false);
  });
});

describe('task payloads', () => {
  it('carry the threadId so the thread events feed can select them', () => {
    const done: TaskCompletedPayload = { taskId: 't', threadId: 'th', replyEventId: 'r' };
    const failed: TaskFailedPayload = { taskId: 't', threadId: 'th', error: 'e', code: 'unknown' };
    expect(done.threadId).toBe('th');
    expect(failed.threadId).toBe('th');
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
    expect(
      messageReceivedSchema.safeParse({ threadId: ULID, text: 'a'.repeat(8001) }).success,
    ).toBe(false);
    expect(messageReceivedSchema.safeParse({ threadId: 'nope', text: 'x' }).success).toBe(false);
    expect(
      messageReceivedSchema.safeParse({ threadId: ULID, text: 'x', targetAgentId: 'bad' }).success,
    ).toBe(false);
  });

  it('parses a web payload without channel and one with channel', () => {
    expect(messageReceivedSchema.parse({ threadId: ULID, text: 'x' }).channel).toBeUndefined();
    const channel = { kind: 'slack', conversationRef: 'C1', externalUserId: 'U1' };
    expect(messageReceivedSchema.parse({ threadId: ULID, text: 'x', channel }).channel).toEqual(
      channel,
    );
  });
});

describe('channel contracts', () => {
  const channel = { kind: 'sms', conversationRef: '+1', externalUserId: '+1' };

  it('rejects a bad channel kind', () => {
    const bad = { ...channel, kind: 'fax' };
    expect(
      messageReceivedSchema.safeParse({ threadId: ULID, text: 'x', channel: bad }).success,
    ).toBe(false);
  });

  it('rejects oversized channel message text', () => {
    const base = { userId: ULID, threadId: ULID, channel };
    expect(channelMessageRequestSchema.safeParse({ ...base, text: 'hi' }).success).toBe(true);
    expect(channelMessageRequestSchema.safeParse({ ...base, text: 'a'.repeat(8001) }).success).toBe(
      false,
    );
  });

  it('validates notify item bounds', () => {
    const base = { userId: ULID, agentId: ULID, destination: channel };
    const item = { kind: 'reply', text: 'hi' };
    expect(notifyRequestSchema.safeParse({ ...base, items: [item] }).success).toBe(true);
    expect(notifyRequestSchema.safeParse({ ...base, items: [] }).success).toBe(false);
    expect(
      notifyRequestSchema.safeParse({ ...base, items: [{ ...item, text: 'a'.repeat(8001) }] })
        .success,
    ).toBe(false);
  });
});

describe('agent message contracts', () => {
  const valid = {
    id: ULID,
    userId: ULID,
    senderAgentId: ULID,
    recipientAgentId: ULID,
    threadId: ULID,
    correlationId: ULID,
    idempotencyKey: 'k1',
    hop: 0,
    senderTaskId: ULID,
    text: 'hi',
  };
  const ok = (over: Record<string, unknown>): boolean =>
    agentMessageSchema.safeParse({ ...valid, ...over }).success;

  it('registers agent.message as an internal event type', () => {
    expect(EVENT_TYPES.agentMessage).toBe('agent.message');
    expect(INTERNAL_EVENT_TYPES.has('agent.message')).toBe(true);
  });

  it('registers routine.run.skipped as an internal event type', () => {
    expect(EVENT_TYPES.routineRunSkipped).toBe('routine.run.skipped');
    expect(INTERNAL_EVENT_TYPES.has('routine.run.skipped')).toBe(true);
  });

  it('registers agent.message.dropped as an internal event type', () => {
    expect(EVENT_TYPES.agentMessageDropped).toBe('agent.message.dropped');
    expect(INTERNAL_EVENT_TYPES.has('agent.message.dropped')).toBe(true);
  });

  it('exposes positive default limits', () => {
    for (const value of Object.values(DEFAULT_AGENT_MESSAGE_LIMITS)) {
      expect(Number.isInteger(value) && value > 0).toBe(true);
    }
  });

  it('pins the default limits to the #77 spec', () => {
    expect(DEFAULT_AGENT_MESSAGE_LIMITS).toEqual({
      maxHops: 3,
      maxWakesPerCorrelation: 10,
      maxPerUserPerHour: 200,
      maxFanOutPerTask: 5,
    });
  });

  it('parses a dropped payload without text and rejects unknown reasons', () => {
    const dropped = {
      reason: 'hop_limit',
      stage: 'send',
      userId: ULID,
      senderAgentId: ULID,
      recipientAgentId: ULID,
      senderTaskId: ULID,
      hop: 6,
      limit: 5,
    };
    expect(agentMessageDroppedPayloadSchema.safeParse(dropped).success).toBe(true);
    const withThread = agentMessageDroppedPayloadSchema.parse({ ...dropped, threadId: ULID });
    expect(withThread.threadId).toBe(ULID);
    const held = { ...dropped, reason: 'taint_held', approvalId: ULID };
    expect(agentMessageDroppedPayloadSchema.parse(held).approvalId).toBe(ULID);
    expect(agentMessageDroppedPayloadSchema.safeParse({ ...held, approvalId: 'ap' }).success).toBe(
      false,
    );
    expect(AGENT_MESSAGE_DROP_REASONS).toContain(dropped.reason);
    expect(agentMessageDroppedPayloadSchema.safeParse({ ...dropped, reason: 'x' }).success).toBe(
      false,
    );
    expect(agentMessageDroppedPayloadSchema.safeParse({ ...dropped, stage: 'x' }).success).toBe(
      false,
    );
  });

  it('parses a valid message, defaulting priority and leaving inReplyTo optional', () => {
    const out = agentMessageSchema.parse(valid);
    expect(out.priority).toBe('normal');
    expect(out.inReplyTo).toBeUndefined();
    expect(ok({ inReplyTo: ULID, priority: 'high' })).toBe(true);
  });

  it('rejects an empty or non-ULID inReplyTo', () => {
    expect(ok({ inReplyTo: '' })).toBe(false);
    expect(ok({ inReplyTo: 'nope' })).toBe(false);
  });

  it('rejects negative and fractional hop', () => {
    expect(ok({ hop: -1 })).toBe(false);
    expect(ok({ hop: 1.5 })).toBe(false);
    expect(ok({ hop: 3 })).toBe(true);
  });

  it('bounds text by UTF-8 bytes', () => {
    expect(ok({ text: 'a'.repeat(16384) })).toBe(true);
    expect(ok({ text: 'a'.repeat(16385) })).toBe(false);
    // 5462 x 3 bytes = 16386 bytes, though only 5462 characters.
    expect(ok({ text: '€'.repeat(5462) })).toBe(false);
    expect(ok({ text: '€'.repeat(5461) })).toBe(true);
    expect(ok({ text: '' })).toBe(false);
  });

  it('bounds the idempotency key', () => {
    expect(ok({ idempotencyKey: '' })).toBe(false);
    expect(ok({ idempotencyKey: 'k'.repeat(129) })).toBe(false);
    expect(ok({ idempotencyKey: 'k'.repeat(128) })).toBe(true);
  });

  it.each([
    'id',
    'userId',
    'senderAgentId',
    'recipientAgentId',
    'threadId',
    'correlationId',
    'senderTaskId',
  ])('rejects a non-ULID %s', (field) => {
    expect(ok({ [field]: 'nope' })).toBe(false);
  });

  it('rejects an unknown priority', () => {
    expect(ok({ priority: 'urgent' })).toBe(false);
  });

  it('event payload carries messageId and never the text', () => {
    const payload: Record<string, unknown> = { ...valid, messageId: ULID };
    delete payload['id'];
    delete payload['text'];
    expect(agentMessageEventPayloadSchema.safeParse(payload).success).toBe(true);
    const out = agentMessageEventPayloadSchema.parse({ ...payload, text: 'secret' });
    expect(out).not.toHaveProperty('text');
    expect(out.messageId).toBe(ULID);
    expect(out.threadId).toBe(ULID);
  });
});

describe('taskFailedPayloadSchema', () => {
  const base = { taskId: 't', threadId: 'th', error: 'boom' };

  it('lists the reason codes clients map to copy', () => {
    expect(TASK_FAILURE_CODES).toEqual(['no_worker', 'provider', 'auth', 'unknown']);
  });

  it.each(TASK_FAILURE_CODES)('parses code %s', (code) => {
    expect(taskFailedPayloadSchema.parse({ ...base, code })).toEqual({ ...base, code });
  });

  it('parses an older event without a code', () => {
    const parsed = taskFailedPayloadSchema.parse(base);
    expect(parsed).toEqual(base);
    expect(parsed.code).toBeUndefined();
  });

  it('rejects an unlisted code and a missing error', () => {
    expect(taskFailedPayloadSchema.safeParse({ ...base, code: 'nope' }).success).toBe(false);
    expect(taskFailedPayloadSchema.safeParse({ taskId: 't', threadId: 'th' }).success).toBe(false);
  });
});
