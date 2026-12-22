import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  patches: new Set<string>(),
  prepareWorkspace: vi.fn(),
}));

class FakeCancel extends Error {}

class FakeScope {
  static current() {
    return { consideredCancelled: false };
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  cancel(): void {}
}

vi.mock('@temporalio/workflow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@temporalio/workflow')>()),
  CancellationScope: FakeScope,
  condition: () => Promise.resolve(true),
  isCancellation: (err: unknown) => err instanceof FakeCancel,
  patched: (id: string) => sdk.patches.has(id),
  proxyActivities: () => ({
    prepareSubAgentWorkspace: sdk.prepareWorkspace,
    mergeSubAgentWorkspaces: vi.fn().mockResolvedValue({ notes: [], extra: '' }),
  }),
  startChild: () => Promise.resolve({ result: () => Promise.resolve({}), cancel: () => undefined }),
}));

const { PARALLEL_PREPARE_PATCH, runDelegations } = await import('./delegation-wait.js');

const input = {
  ...{ taskId: 'T', userId: 'U', ownerAgentId: 'A', threadId: 'TH' },
  ...{ sourceEventId: 'E', mode: 'normal' as const, userText: 'go' },
};
const base = {
  ...{ taskId: 'T', userId: 'U', agentId: 'A', threadId: 'TH', userText: 'go' },
  ...{ instructions: '', modelClass: 'coordinator', context: { turns: [], memoryItems: [] } },
  ...{ tools: [], definitionVersion: '1' },
};

describe('parallel prepareAll under PARALLEL_PREPARE_PATCH', () => {
  beforeEach(() => {
    sdk.patches = new Set([PARALLEL_PREPARE_PATCH]);
    sdk.prepareWorkspace.mockReset();
  });

  it('starts multiple prepareSubAgent calls in parallel while serializing same-repo workspace prep', async () => {
    let prepareActive = 0;
    let preparePeak = 0;
    let sameRepoActive = 0;
    let sameRepoPeak = 0;
    const prepareSubAgent = vi.fn(async (req: { requestId: string }) => {
      prepareActive += 1;
      preparePeak = Math.max(preparePeak, prepareActive);
      await new Promise((r) => setTimeout(r, 15));
      prepareActive -= 1;
      return {
        status: 'started' as const,
        subAgentId: `sub-${req.requestId}`,
        childTaskId: `child-${req.requestId}`,
        name: req.requestId,
        workspace: 'pending' as const,
        childInput: input,
      };
    });
    sdk.prepareWorkspace.mockImplementation(async (req: { childInput: typeof input }) => {
      sameRepoActive += 1;
      sameRepoPeak = Math.max(sameRepoPeak, sameRepoActive);
      await new Promise((r) => setTimeout(r, 15));
      sameRepoActive -= 1;
      return { status: 'ready', childInput: req.childInput };
    });
    const acts = {
      prepareDelegation: vi.fn(),
      collectDelegationResult: vi.fn(),
      prepareSubAgent,
      collectSubAgentResult: vi.fn().mockResolvedValue({ content: 'ok', isError: false }),
      requestWrapUp: vi.fn(),
    };
    const deps = {
      acts,
      setTaskStatus: vi.fn().mockResolvedValue(undefined),
      runMessages: vi.fn((s: { state: unknown }) => Promise.resolve(s.state)),
      waitApprovals: vi.fn().mockResolvedValue(undefined),
      toldCancel: () => false,
    };
    await runDelegations(
      input,
      base,
      {
        kind: 'delegations',
        calls: [],
        spawnCalls: [
          { toolUseId: 't1', requestId: 'r1', input: { repo: '~/app' } },
          { toolUseId: 't2', requestId: 'r2', input: { repo: '~/app' } },
        ],
        messageCalls: [],
        approvalIds: [],
        state: { messages: [], pending: [] },
      },
      deps as never,
    );
    expect(preparePeak).toBe(2);
    expect(sameRepoPeak).toBe(1);
  });

  it('waits for sibling prepareSubAgent calls to settle before throwing on rejection', async () => {
    let firstFinished = false;
    const prepareSubAgent = vi.fn(async (req: { requestId: string }) => {
      if (req.requestId === 'r2') throw new Error('boom');
      await new Promise((r) => setTimeout(r, 25));
      firstFinished = true;
      return {
        status: 'started' as const,
        subAgentId: 'sub-r1',
        childTaskId: 'child-r1',
        name: 'r1',
        childInput: input,
      };
    });
    const deps = {
      acts: {
        prepareDelegation: vi.fn(),
        collectDelegationResult: vi.fn(),
        prepareSubAgent,
        collectSubAgentResult: vi.fn(),
        requestWrapUp: vi.fn(),
      },
      setTaskStatus: vi.fn().mockResolvedValue(undefined),
      runMessages: vi.fn((s: { state: unknown }) => Promise.resolve(s.state)),
      waitApprovals: vi.fn().mockResolvedValue(undefined),
      toldCancel: () => false,
    };
    await expect(
      runDelegations(
        input,
        base,
        {
          kind: 'delegations',
          calls: [],
          spawnCalls: [
            { toolUseId: 't1', requestId: 'r1', input: {} },
            { toolUseId: 't2', requestId: 'r2', input: {} },
          ],
          messageCalls: [],
          approvalIds: [],
          state: { messages: [], pending: [] },
        },
        deps as never,
      ),
    ).rejects.toThrow('boom');
    expect(firstFinished).toBe(true);
  });

  it('propagates cancellation across same-repo workspace queue without starting later items', async () => {
    const prepareSubAgent = vi.fn(async (req: { requestId: string }) => ({
      status: 'started' as const,
      subAgentId: `sub-${req.requestId}`,
      childTaskId: `child-${req.requestId}`,
      name: req.requestId,
      workspace: 'pending' as const,
      childInput: input,
    }));
    sdk.prepareWorkspace.mockRejectedValueOnce(new FakeCancel('cancelled'));
    const deps = {
      acts: {
        prepareDelegation: vi.fn(),
        collectDelegationResult: vi.fn(),
        prepareSubAgent,
        collectSubAgentResult: vi.fn(),
        requestWrapUp: vi.fn(),
      },
      setTaskStatus: vi.fn().mockResolvedValue(undefined),
      runMessages: vi.fn((s: { state: unknown }) => Promise.resolve(s.state)),
      waitApprovals: vi.fn().mockResolvedValue(undefined),
      toldCancel: () => false,
    };
    await expect(
      runDelegations(
        input,
        base,
        {
          kind: 'delegations',
          calls: [],
          spawnCalls: [
            { toolUseId: 't1', requestId: 'r1', input: { repo: '~/app' } },
            { toolUseId: 't2', requestId: 'r2', input: { repo: '~/app' } },
          ],
          messageCalls: [],
          approvalIds: [],
          state: { messages: [], pending: [] },
        },
        deps as never,
      ),
    ).rejects.toBeInstanceOf(FakeCancel);
    expect(sdk.prepareWorkspace).toHaveBeenCalledTimes(1);
  });
});
