import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * cancelEnd without a Temporal server (#1476): the SDK's `patched`, `isCancellation`,
 * `workflowInfo` and the activity proxy are stubbed, so what is checked is which cancellations
 * record the task as cancelled, and with what reason.
 */
const sdk = vi.hoisted(() => ({
  patches: new Set<string>(),
  parent: undefined as { workflowId: string } | undefined,
  record: vi.fn(),
}));

vi.mock('@temporalio/workflow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@temporalio/workflow')>()),
  isCancellation: (e: unknown) => (e as { name?: string }).name === 'CancelledFailure',
  patched: (id: string) => sdk.patches.has(id),
  workflowInfo: () => ({ parent: sdk.parent }),
  proxyActivities: () => ({ recordTaskCancelled: sdk.record }),
  CancellationScope: { nonCancellable: <T>(fn: () => Promise<T>) => fn() },
}));

const {
  TASK_CANCEL_UNTOLD_PATCH,
  TASK_CANCEL_UNTOLD_TOP_PATCH,
  TASK_USER_CANCEL_PATCH,
  TASK_USER_CANCEL_V2_PATCH,
  cancelEnd,
} = await import('./task-cancel.js');

const input = {
  ...{ taskId: 'T', userId: 'U', ownerAgentId: 'A', threadId: 'TH' },
  ...{ sourceEventId: 'E', mode: 'normal' as const, userText: 'hello' },
};
const cancellation = { name: 'CancelledFailure' };
const told = (reason?: string) => ({ reason: () => reason as never });

describe('cancelEnd', () => {
  beforeEach(() => {
    sdk.patches = new Set([TASK_USER_CANCEL_PATCH, TASK_USER_CANCEL_V2_PATCH]);
    sdk.parent = undefined;
    sdk.record.mockReset();
    sdk.record.mockResolvedValue({ kind: 'cancelled' });
  });

  it('records a cancel the task was told about with that reason', async () => {
    sdk.patches.add(TASK_CANCEL_UNTOLD_PATCH);
    expect(await cancelEnd(input, told('user'), cancellation)).toEqual({ kind: 'cancelled' });
    expect(sdk.record).toHaveBeenCalledWith({
      userId: 'U',
      taskId: 'T',
      payload: { taskId: 'T', agentId: 'A', threadId: 'TH', reason: 'user' },
    });
  });

  it('records a child cancelled without a reason as parent_cancelled, so its row is not left running', async () => {
    sdk.patches.add(TASK_CANCEL_UNTOLD_PATCH);
    sdk.parent = { workflowId: 'parent' };
    expect(await cancelEnd(input, told(), cancellation)).toEqual({ kind: 'cancelled' });
    expect(sdk.record).toHaveBeenCalledTimes(1);
    expect(sdk.record.mock.calls[0]?.[0].payload.reason).toBe('parent_cancelled');
  });

  it('records a child of a deleted agent with the reason it was told, not parent_cancelled (#1476)', async () => {
    sdk.patches.add(TASK_CANCEL_UNTOLD_PATCH);
    sdk.parent = { workflowId: 'parent' };
    expect(await cancelEnd(input, told('agent_deleted'), cancellation)).toEqual({
      kind: 'cancelled',
    });
    expect(sdk.record.mock.calls[0]?.[0].payload.reason).toBe('agent_deleted');
  });

  it('lets a child whose reply won the race finish normally', async () => {
    sdk.patches.add(TASK_CANCEL_UNTOLD_PATCH);
    sdk.parent = { workflowId: 'parent' };
    sdk.record.mockResolvedValue({ kind: 'replied', replyEventId: 'R' });
    expect(await cancelEnd(input, told(), cancellation)).toEqual({
      kind: 'finish',
      replyEventId: 'R',
    });
  });

  it('leaves a top-level task cancelled without a reason to its canceller before the top patch (replay)', async () => {
    sdk.patches.add(TASK_CANCEL_UNTOLD_PATCH);
    expect(await cancelEnd(input, told(), cancellation)).toEqual({ kind: 'failure' });
    expect(sdk.record).not.toHaveBeenCalled();
  });

  it('records a top-level task cancelled without a signal as user once TASK_CANCEL_UNTOLD_TOP_PATCH is active', async () => {
    sdk.patches.add(TASK_CANCEL_UNTOLD_PATCH);
    sdk.patches.add(TASK_CANCEL_UNTOLD_TOP_PATCH);
    expect(await cancelEnd(input, told(), cancellation)).toEqual({ kind: 'cancelled' });
    expect(sdk.record).toHaveBeenCalledWith({
      userId: 'U',
      taskId: 'T',
      payload: { taskId: 'T', agentId: 'A', threadId: 'TH', reason: 'user' },
    });
  });

  it('keeps the old end for a workflow that started before the patch (replay)', async () => {
    sdk.parent = { workflowId: 'parent' };
    expect(await cancelEnd(input, told(), cancellation)).toEqual({ kind: 'failure' });
    expect(sdk.record).not.toHaveBeenCalled();
  });

  it('never treats a plain failure as a cancel', async () => {
    sdk.patches.add(TASK_CANCEL_UNTOLD_PATCH);
    sdk.parent = { workflowId: 'parent' };
    expect(await cancelEnd(input, told('user'), new Error('boom'))).toEqual({ kind: 'failure' });
    expect(sdk.record).not.toHaveBeenCalled();
  });
});
