import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import { describe, expect, it, vi } from 'vitest';
import type { GuardClient } from '../guard/client.js';
import { GUARD_UNAVAILABLE, withGuardOrUnavailable } from './guard-availability.js';
import type { ToolContext } from './tools.js';

const missingSvid = () =>
  ApplicationFailure.nonRetryable('no svid', WORKER_FAILURE_TYPES.missingAgentSvid);
const notConfigured = () =>
  ApplicationFailure.nonRetryable('no guard', WORKER_FAILURE_TYPES.guardNotConfigured);

function setup(guardFor: ToolContext['guardFor']) {
  const warn = vi.fn();
  const ctx = { taskId: 't1', agentId: 'a1', guardFor, logger: { warn } } as unknown as ToolContext;
  return { ctx, warn };
}

describe('withGuardOrUnavailable', () => {
  it('returns the callback result for a resolved client', async () => {
    const guard = {} as GuardClient;
    const { ctx, warn } = setup(() => guard);
    await expect(withGuardOrUnavailable(ctx, async (g) => g)).resolves.toBe(guard);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['missing SVID', missingSvid(), WORKER_FAILURE_TYPES.missingAgentSvid],
    ['no Guard connection', notConfigured(), WORKER_FAILURE_TYPES.guardNotConfigured],
  ])('maps a %s thrown while resolving the client', async (_label, err, type) => {
    const { ctx, warn } = setup(() => {
      throw err;
    });
    await expect(withGuardOrUnavailable(ctx, async () => 'x')).resolves.toBe(GUARD_UNAVAILABLE);
    expect(warn).toHaveBeenCalledWith(
      { taskId: 't1', agentId: 'a1', type, error: err.message },
      'guard.unavailable',
    );
  });

  it('maps a missing SVID thrown from proposeAction the same way', async () => {
    const { ctx, warn } = setup(() => ({}) as GuardClient);
    const err = missingSvid();
    const out = await withGuardOrUnavailable(ctx, () => Promise.reject(err));
    expect(out).toBe(GUARD_UNAVAILABLE);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ type: WORKER_FAILURE_TYPES.missingAgentSvid }),
      'guard.unavailable',
    );
  });

  it('propagates other errors from resolving and from the callback', async () => {
    const boom = new Error('boom');
    const resolving = setup(() => {
      throw boom;
    });
    await expect(withGuardOrUnavailable(resolving.ctx, async () => 'x')).rejects.toBe(boom);
    const calling = setup(() => ({}) as GuardClient);
    await expect(withGuardOrUnavailable(calling.ctx, () => Promise.reject(boom))).rejects.toBe(
      boom,
    );
    const other = ApplicationFailure.nonRetryable('x', 'SomethingElse');
    await expect(withGuardOrUnavailable(calling.ctx, () => Promise.reject(other))).rejects.toBe(
      other,
    );
    expect(resolving.warn).not.toHaveBeenCalled();
    expect(calling.warn).not.toHaveBeenCalled();
  });
});
