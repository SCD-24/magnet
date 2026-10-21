import { describe, expect, it } from 'vitest';
import { TASK_FAILURE_CODES, taskFailedPayloadSchema } from './index.js';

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
