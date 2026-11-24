import { describe, expect, it } from 'vitest';
import { parseUpstreamStatus, taskFailedPayloadSchema } from './task-events.js';

describe('upstream status', () => {
  it.each([
    [429, 429],
    ['503', 503],
    [100, 100],
    [599, 599],
    [99, undefined],
    [600, undefined],
    ['99', undefined],
    ['1000', undefined],
    ['abc', undefined],
    ['4 9', undefined],
    [429.5, undefined],
    [Number.NaN, undefined],
    [null, undefined],
    [undefined, undefined],
  ])('parseUpstreamStatus(%j) is %j', (value, expected) => {
    expect(parseUpstreamStatus(value)).toBe(expected);
  });

  it('is optional in the task.failed schema and bounded to 100-599', () => {
    const base = { taskId: 't', threadId: 'th', error: 'e' };
    expect(taskFailedPayloadSchema.parse(base)).not.toHaveProperty('upstreamStatus');
    expect(taskFailedPayloadSchema.parse({ ...base, upstreamStatus: 529 }).upstreamStatus).toBe(
      529,
    );
    for (const bad of [99, 600, 4.5, '529'])
      expect(taskFailedPayloadSchema.safeParse({ ...base, upstreamStatus: bad }).success).toBe(
        false,
      );
  });
});
