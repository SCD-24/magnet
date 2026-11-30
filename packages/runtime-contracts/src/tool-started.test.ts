import { describe, expect, it } from 'vitest';
import { EVENT_TYPES, INTERNAL_EVENT_TYPES } from './index.js';
import { TOOL_TARGET_VALUE_MAX_LENGTH, toolStartedPayloadSchema } from './tool-started.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('tool started contract', () => {
  const payload = {
    taskId: ULID,
    agentId: ULID,
    toolRef: 'mail@1',
    action: 'send',
    requestId: ULID,
  };

  it('round-trips a payload through JSON', () => {
    expect(toolStartedPayloadSchema.parse(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
  });

  it('rejects a payload missing the request id or with a non-ULID id', () => {
    const { requestId, ...noRequest } = payload;
    expect(requestId).toBe(ULID);
    expect(toolStartedPayloadSchema.safeParse(noRequest).success).toBe(false);
    expect(toolStartedPayloadSchema.safeParse({ ...payload, taskId: 't1' }).success).toBe(false);
  });

  it('strips fields beyond the five it carries, so no input value or status reaches the event', () => {
    const parsed = toolStartedPayloadSchema.parse({ ...payload, input: { to: 'x' }, status: 'ok' });
    expect(Object.keys(parsed).sort()).toEqual([
      'action',
      'agentId',
      'requestId',
      'taskId',
      'toolRef',
    ]);
  });

  it('keeps an optional target and strips extra keys inside it', () => {
    const target = { kind: 'path', value: '/home/a/notes.md' };
    expect(toolStartedPayloadSchema.parse({ ...payload, target }).target).toEqual(target);
    const parsed = toolStartedPayloadSchema.parse({ ...payload, target: { ...target, raw: 'x' } });
    expect(parsed.target).toEqual(target);
  });

  it('rejects a target with an unknown kind or a value over the length bound', () => {
    const kind = { kind: 'file', value: 'a' };
    expect(toolStartedPayloadSchema.safeParse({ ...payload, target: kind }).success).toBe(false);
    const tooLong = { kind: 'path', value: 'a'.repeat(TOOL_TARGET_VALUE_MAX_LENGTH + 1) };
    expect(toolStartedPayloadSchema.safeParse({ ...payload, target: tooLong }).success).toBe(false);
  });

  it('accepts a 1000-char path target, so a long valid path does not drop the event', () => {
    const target = { kind: 'path', value: 'a'.repeat(1000) };
    expect(toolStartedPayloadSchema.safeParse({ ...payload, target }).success).toBe(true);
  });

  it('registers tool.started as an internal event type', () => {
    expect(EVENT_TYPES.toolStarted).toBe('tool.started');
    expect(INTERNAL_EVENT_TYPES.has('tool.started')).toBe(true);
  });
});
