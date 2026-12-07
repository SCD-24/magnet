import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import type { RuntimeActivityDeps } from './activities.js';
import { SCRATCH_CLEAR_RPC_TIMEOUT_MS, scratchActivities } from './task-scratch-activity.js';

const IDS = { userId: 'U', agentId: 'A', taskId: 'T' };

describe('clearTaskScratch activity', () => {
  it('asks the computer runtime to clear the folder, with a bounded call', async () => {
    const clearTaskScratch = vi.fn().mockResolvedValue({ outcome: 2 });
    await scratchActivities({ clearTaskScratch }).clearTaskScratch(IDS);
    expect(clearTaskScratch).toHaveBeenCalledExactlyOnceWith(IDS, {
      timeoutMs: SCRATCH_CLEAR_RPC_TIMEOUT_MS,
    });
  });

  it('does nothing when no computer runtime is configured', async () => {
    await expect(scratchActivities(undefined).clearTaskScratch(IDS)).resolves.toBeUndefined();
  });

  it.each([
    Code.InvalidArgument,
    Code.PermissionDenied,
    Code.FailedPrecondition,
    Code.Unauthenticated,
    Code.Unimplemented,
  ])('does not retry a refusal that asking again cannot change (code %s)', async (code) => {
    const clearTaskScratch = vi.fn().mockRejectedValue(new ConnectError('refused', code));
    await expect(
      scratchActivities({ clearTaskScratch }).clearTaskScratch(IDS),
    ).rejects.toMatchObject({ nonRetryable: true, message: expect.stringContaining('refused') });
  });

  it('throws any other failure on as it is, so Temporal retries it', async () => {
    const down = new ConnectError('down', Code.Unavailable);
    const clearTaskScratch = vi.fn().mockRejectedValue(down);
    await expect(scratchActivities({ clearTaskScratch }).clearTaskScratch(IDS)).rejects.toBe(down);
  });

  it('is served by the runtime through its computer client', async () => {
    const clearTaskScratch = vi.fn().mockResolvedValue({ outcome: 1 });
    const computerRuntime = { getComputerSettings: vi.fn(), clearTaskScratch };
    const deps = { pool: {}, memory: {}, agents: {}, computerRuntime };
    await createRuntimeActivities(deps as unknown as RuntimeActivityDeps).clearTaskScratch(IDS);
    expect(clearTaskScratch).toHaveBeenCalledOnce();
  });
});
