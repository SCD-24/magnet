import { describe, expect, it } from 'vitest';
import { callShapeOf, NOT_RUN_CLASS_PREFIX, toolOutcomePayloadSchema } from './tool-outcome.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('tool outcome contracts', () => {
  const payload = {
    taskId: ULID,
    agentId: ULID,
    toolRef: 'mail@1',
    action: 'send',
    requestId: ULID,
    decisionId: ULID,
    callShape: { tool: 'mail@1', names: ['body', 'to'] },
    status: 'error',
    errorClass: 'timeout',
    taint: ['web'],
    durationMs: 12,
    resultBytes: 0,
    selfReported: true,
  };

  it('round-trips a payload through JSON and keeps optional fields optional', () => {
    const parsed = toolOutcomePayloadSchema.parse(JSON.parse(JSON.stringify(payload)));
    expect(parsed).toEqual(payload);
    const { decisionId, durationMs, resultBytes, selfReported, ...required } = payload;
    expect(decisionId).toBe(ULID);
    expect(durationMs).toBe(12);
    expect(resultBytes).toBe(0);
    expect(selfReported).toBe(true);
    expect(toolOutcomePayloadSchema.safeParse(required).success).toBe(true);
  });

  it('rejects a bad status, an empty or oversize errorClass, and a non-ULID id', () => {
    const bad = (over: Record<string, unknown>) =>
      toolOutcomePayloadSchema.safeParse({ ...payload, ...over }).success;
    expect(bad({ status: 'unknown' })).toBe(false);
    expect(bad({ errorClass: '' })).toBe(false);
    expect(bad({ errorClass: 'e'.repeat(65) })).toBe(false);
    expect(bad({ errorClass: 'e'.repeat(64) })).toBe(true);
    expect(bad({ taskId: 'nope' })).toBe(false);
    expect(bad({ decisionId: 'nope' })).toBe(false);
    expect(bad({ selfReported: false })).toBe(false);
    expect(bad({ durationMs: -1 })).toBe(false);
  });

  it('accepts the denied, expired and cancelled statuses of a call that never ran', () => {
    for (const status of ['denied', 'expired', 'cancelled']) {
      expect(toolOutcomePayloadSchema.safeParse({ ...payload, status }).success).toBe(true);
    }
  });

  it('accepts the ok, error and blocked statuses', () => {
    for (const status of ['ok', 'error', 'blocked']) {
      expect(toolOutcomePayloadSchema.safeParse({ ...payload, status }).success).toBe(true);
    }
  });

  it('requires errorClass', () => {
    const { errorClass, ...rest } = payload;
    expect(errorClass).toBe('timeout');
    expect(toolOutcomePayloadSchema.safeParse(rest).success).toBe(false);
  });

  it('pins the not-run errorClass prefix', () => {
    expect(NOT_RUN_CLASS_PREFIX).toBe('not_run:');
  });
});

describe('callShapeOf', () => {
  it('returns the tool ref and the sorted top-level key names', () => {
    expect(callShapeOf('mail@1', 'send', { to: 'a', body: 'b', attachments: [] })).toEqual({
      tool: 'mail@1',
      names: ['attachments', 'body', 'to'],
    });
  });

  it('never leaks input values', () => {
    const secret = 'sk-live-SECRET-VALUE-123';
    const input = { token: secret, nested: { password: 'hunter2' }, list: ['x-secret-item'] };
    const shape = callShapeOf('api@2', 'call', input);
    const serialized = JSON.stringify(shape);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('x-secret-item');
    expect(shape.names).toEqual(['list', 'nested', 'token']);
    expect(toolOutcomePayloadSchema.shape.callShape.parse(shape)).toEqual(shape);
  });

  it('gives no names for non-object input', () => {
    expect(callShapeOf('t@1', 'a', null).names).toEqual([]);
    expect(callShapeOf('t@1', 'a', 'secret-string').names).toEqual([]);
    expect(callShapeOf('t@1', 'a', ['secret-item']).names).toEqual([]);
  });
});
