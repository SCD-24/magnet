import { describe, expect, it } from 'vitest';
import { EVENT_TYPES, INTERNAL_EVENT_TYPES } from './index.js';
import { toolStartedPayloadSchema } from './tool-started.js';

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

  it('registers tool.started as an internal event type', () => {
    expect(EVENT_TYPES.toolStarted).toBe('tool.started');
    expect(INTERNAL_EVENT_TYPES.has('tool.started')).toBe(true);
  });
});
