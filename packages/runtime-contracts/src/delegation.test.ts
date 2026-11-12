import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DELEGATION_LIMITS,
  DELEGATE_TOOL_INPUT_SCHEMA,
  DELEGATE_TOOL_NAME,
  DELEGATE_TOOL_REF,
  MAX_ACCEPTANCE_CRITERIA_LENGTH,
  MAX_ROOM_DELEGATION_DEPTH,
  delegateToolInputSchema,
} from './delegation.js';
import { MAX_AGENT_MESSAGE_TEXT_BYTES } from './agent-message.js';
import { agentMessageEventPayloadSchema } from './agent-message.js';

const SENDER = '01JZ0000000000000000000A11';
const ULID = '01JZ0000000000000000000A12';

describe('delegation constants', () => {
  it('names the tool and sets 60-minute wait and depth 2', () => {
    expect(DELEGATE_TOOL_REF).toBe('magnet.delegate');
    expect(DELEGATE_TOOL_NAME).toBe('delegate_task');
    expect(DEFAULT_DELEGATION_LIMITS).toEqual({ waitMs: 3_600_000, maxDepth: 2 });
  });

  it('lets room delegation go one step deep', () => {
    expect(MAX_ROOM_DELEGATION_DEPTH).toBe(1);
  });
});

describe('delegateToolInputSchema', () => {
  it('accepts recipient and task, trims the handle, allows criteria', () => {
    const r = delegateToolInputSchema.parse({
      recipient: ' @a ',
      task: 'do it',
      acceptance_criteria: 'done',
    });
    expect(r).toEqual({ recipient: '@a', task: 'do it', acceptance_criteria: 'done' });
  });

  it('rejects oversize task, oversize criteria and empty recipient', () => {
    const big = 'x'.repeat(MAX_AGENT_MESSAGE_TEXT_BYTES + 1);
    expect(delegateToolInputSchema.safeParse({ recipient: 'a', task: big }).success).toBe(false);
    const crit = 'x'.repeat(MAX_ACCEPTANCE_CRITERIA_LENGTH + 1);
    expect(
      delegateToolInputSchema.safeParse({ recipient: 'a', task: 't', acceptance_criteria: crit })
        .success,
    ).toBe(false);
    expect(delegateToolInputSchema.safeParse({ recipient: ' ', task: 't' }).success).toBe(false);
  });

  it('exposes a closed JSON schema requiring recipient and task', () => {
    expect(DELEGATE_TOOL_INPUT_SCHEMA.additionalProperties).toBe(false);
    expect(DELEGATE_TOOL_INPUT_SCHEMA.required).toEqual(['recipient', 'task']);
    expect(Object.keys(DELEGATE_TOOL_INPUT_SCHEMA.properties)).toEqual([
      'recipient',
      'task',
      'acceptance_criteria',
    ]);
  });
});

describe('agent.message event payload kind', () => {
  const base = {
    messageId: ULID,
    userId: ULID,
    senderAgentId: SENDER,
    recipientAgentId: ULID,
    threadId: ULID,
    correlationId: ULID,
    idempotencyKey: 'k',
    hop: 0,
    senderTaskId: ULID,
    priority: 'normal',
  };
  it('accepts the optional kind and rejects unknown ones', () => {
    expect(agentMessageEventPayloadSchema.safeParse(base).success).toBe(true);
    expect(
      agentMessageEventPayloadSchema.safeParse({ ...base, kind: 'delegation_result' }).success,
    ).toBe(true);
    expect(agentMessageEventPayloadSchema.safeParse({ ...base, kind: 'x' }).success).toBe(false);
  });
});
