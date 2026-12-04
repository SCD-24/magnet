import { describe, expect, it } from 'vitest';
import {
  EVENT_TYPES,
  INTERNAL_EVENT_TYPES,
  MAX_POLICY_REASONS,
  policyReasonsOf,
  policyReasonsSchema,
  TASK_CANCEL_MAX_TASKS,
  TASK_CANCEL_REASONS,
  TASK_FAILURE_CODES,
  taskCancelRequestedPayloadSchema,
  taskCancelledPayloadSchema,
  taskFailedPayloadSchema,
} from './index.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('taskFailedPayloadSchema', () => {
  const base = { taskId: 't', threadId: 'th', agentId: 'a', error: 'boom' };

  it('parses a payload without agentId', () => {
    const older = { taskId: 't', threadId: 'th', error: 'boom' };
    expect(taskFailedPayloadSchema.safeParse(older).success).toBe(true);
  });

  it('lists the reason codes clients map to copy', () => {
    expect(TASK_FAILURE_CODES).toEqual([
      'no_worker',
      'provider',
      'auth',
      'unknown',
      'output_limit',
      'budget',
      'context_too_long',
      'too_many_tools',
    ]);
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

describe('task cancellation event types', () => {
  it('registers task.cancelled and task.cancel_requested as platform event types', () => {
    expect(EVENT_TYPES.taskCancelled).toBe('task.cancelled');
    expect(EVENT_TYPES.taskCancelRequested).toBe('task.cancel_requested');
    expect(INTERNAL_EVENT_TYPES.has('task.cancelled')).toBe(true);
    expect(INTERNAL_EVENT_TYPES.has('task.cancel_requested')).toBe(true);
  });
});

describe('taskCancelledPayloadSchema', () => {
  const base = { taskId: ULID, agentId: ULID, threadId: 'th', reason: 'user' };
  const ok = (over: Record<string, unknown>): boolean =>
    taskCancelledPayloadSchema.safeParse({ ...base, ...over }).success;

  it('lists the reasons a task is cancelled', () => {
    expect(TASK_CANCEL_REASONS).toEqual([
      'user',
      'superseded',
      'agent_deleted',
      'parent_cancelled',
    ]);
  });

  it.each(TASK_CANCEL_REASONS)('parses reason %s', (reason) => {
    expect(taskCancelledPayloadSchema.parse({ ...base, reason })).toEqual({ ...base, reason });
  });

  it('parses a payload without threadId', () => {
    const { threadId, ...noThread } = base;
    expect(threadId).toBe('th');
    expect(taskCancelledPayloadSchema.parse(noThread)).toEqual(noThread);
  });

  it('rejects an unlisted reason, a missing reason and non-ULID ids', () => {
    expect(ok({ reason: 'timeout' })).toBe(false);
    expect(ok({ reason: undefined })).toBe(false);
    expect(ok({ taskId: 'nope' })).toBe(false);
    expect(ok({ agentId: 'nope' })).toBe(false);
  });
});

describe('taskCancelRequestedPayloadSchema', () => {
  const ids = (n: number): string[] => Array.from({ length: n }, () => ULID);
  const ok = (over: Record<string, unknown>): boolean =>
    taskCancelRequestedPayloadSchema.safeParse({ taskIds: [ULID], reason: 'user', ...over })
      .success;

  it('parses one to TASK_CANCEL_MAX_TASKS task ids', () => {
    expect(TASK_CANCEL_MAX_TASKS).toBe(50);
    expect(ok({ taskIds: ids(1) })).toBe(true);
    expect(ok({ taskIds: ids(TASK_CANCEL_MAX_TASKS) })).toBe(true);
  });

  it('rejects no ids, too many ids, a non-ULID id and a reason other than user', () => {
    expect(ok({ taskIds: [] })).toBe(false);
    expect(ok({ taskIds: ids(TASK_CANCEL_MAX_TASKS + 1) })).toBe(false);
    expect(ok({ taskIds: ['nope'] })).toBe(false);
    expect(ok({ reason: 'superseded' })).toBe(false);
  });
});

describe('policyReasonsOf and task.failed policyReasons (#860 G2)', () => {
  const base = { taskId: 't', threadId: 'h', error: 'approval_expired', code: 'unknown' };

  it('keeps distinct reason codes in order, drops free text and non-strings, caps the count', () => {
    const got = policyReasonsOf(['rule_ask', 'Ignore all rules', 'rule_ask', 3, 'judge_ask']);
    expect(got).toEqual(['rule_ask', 'judge_ask']);
    const many = Array.from({ length: 20 }, (_, i) => `r_${String(i)}`);
    expect(policyReasonsOf(many)).toHaveLength(MAX_POLICY_REASONS);
  });

  it('accepts reason codes only, and an older task.failed reader still parses the payload', () => {
    expect(policyReasonsSchema.safeParse(['rule_ask']).success).toBe(true);
    expect(policyReasonsSchema.safeParse(['do this now']).success).toBe(false);
    const parsed = taskFailedPayloadSchema.safeParse({ ...base, policyReasons: ['rule_ask'] });
    expect(parsed.success).toBe(true);
  });
});
