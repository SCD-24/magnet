import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanUpTask } from './task-cleanup.js';
import type { ChannelTaskInput } from '../delivery-types.js';

const mocks = vi.hoisted(() => ({
  patched: vi.fn(),
  clearTaskScratch: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@temporalio/workflow', () => ({
  patched: mocks.patched,
  log: { error: mocks.error },
  proxyActivities: () => ({ clearTaskScratch: mocks.clearTaskScratch }),
  CancellationScope: { nonCancellable: (fn: () => unknown) => fn() },
}));

const input = { userId: 'U', ownerAgentId: 'A', taskId: 'T' } as ChannelTaskInput;

describe('cleanUpTask', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.patched.mockReturnValue(true);
  });

  it('ends the sub-agents, then clears the scratch folder of the task and its owner', async () => {
    const order: string[] = [];
    const endSubAgents = vi.fn(async () => void order.push('end'));
    mocks.clearTaskScratch.mockImplementation(async () => void order.push('clear'));
    await cleanUpTask(input, endSubAgents);
    expect(order).toEqual(['end', 'clear']);
    expect(endSubAgents).toHaveBeenCalledWith({ userId: 'U', taskId: 'T' });
    expect(mocks.clearTaskScratch).toHaveBeenCalledWith({
      userId: 'U',
      agentId: 'A',
      taskId: 'T',
    });
  });

  it('logs each failed cleanup and never throws; one failing does not skip the other', async () => {
    mocks.clearTaskScratch.mockRejectedValue(new Error('down'));
    const endSubAgents = vi.fn().mockRejectedValue(new Error('db'));
    await expect(cleanUpTask(input, endSubAgents)).resolves.toBeUndefined();
    expect(mocks.error.mock.calls).toEqual([
      ['sub_agents.end_failed', { taskId: 'T', err: 'Error: db' }],
      ['task_scratch.clear_failed', { taskId: 'T', agentId: 'A', err: 'Error: down' }],
    ]);
  });

  it('schedules no clear for a history recorded before the clear existed', async () => {
    mocks.patched.mockReturnValue(false);
    await cleanUpTask(input);
    expect(mocks.clearTaskScratch).not.toHaveBeenCalled();
  });
});
