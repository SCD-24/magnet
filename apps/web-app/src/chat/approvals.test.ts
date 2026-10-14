import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError, type Approval } from '../api';
import { useApprovals } from './approvals';

function approval(id: string): Approval {
  return {
    id,
    taskId: 'T',
    agentId: 'A',
    threadId: 'TH',
    action: { toolRef: 'mail.send', destination: 'x@y', arguments: {} },
    riskClass: 'spend',
    actionHash: `h-${id}`,
    status: 'pending',
    expiresAt: '2030-01-01T00:00:00Z',
    decidedAt: null,
  };
}

function setup() {
  const api = {
    listApprovals: jest.fn().mockResolvedValue({ approvals: [approval('P1')], nextAfter: null }),
    decideApproval: jest.fn().mockResolvedValue({ approved: true, ruleId: null }),
  };
  const stepUp = jest.fn().mockResolvedValue(undefined);
  const onUnauthorized = jest.fn();
  const hook = renderHook(() =>
    useApprovals({ api: api as never, threadId: 'TH', stepUp, onUnauthorized }),
  );
  return { api, stepUp, onUnauthorized, hook };
}

async function loaded(hook: ReturnType<typeof setup>['hook']) {
  await waitFor(() => expect(hook.result.current.state.approvals).toHaveLength(1));
  return hook.result.current.state.approvals[0];
}

describe('useApprovals', () => {
  it('loads pending approvals following nextAfter', async () => {
    const { api, hook } = setup();
    api.listApprovals.mockReset();
    api.listApprovals
      .mockResolvedValueOnce({ approvals: [approval('P2')], nextAfter: 'P2' })
      .mockResolvedValueOnce({ approvals: [approval('P1')], nextAfter: null });
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.state.approvals).toHaveLength(2));
    expect(hook.result.current.state.approvals.map((a) => a.id)).toEqual(['P1', 'P2']);
    expect(api.listApprovals).toHaveBeenLastCalledWith({
      threadId: 'TH',
      status: 'pending',
      after: 'P2',
    });
  });

  it('refetches on refresh', async () => {
    const { api, hook } = setup();
    await loaded(hook);
    api.listApprovals.mockResolvedValue({ approvals: [], nextAfter: null });
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.state.approvals).toHaveLength(0));
  });

  it('submits an approval and marks it resolved', async () => {
    const { api, hook } = setup();
    const item = await loaded(hook);
    act(() => hook.result.current.decide(item, true, true));
    await waitFor(() => expect(hook.result.current.state.ui.P1?.outcome).toBe('approved'));
    expect(api.decideApproval).toHaveBeenCalledWith('P1', {
      approve: true,
      actionHash: 'h-P1',
      alwaysAllow: true,
    });
  });

  it('submits a denial', async () => {
    const { api, hook } = setup();
    api.decideApproval.mockResolvedValue({ approved: false, ruleId: null });
    const item = await loaded(hook);
    act(() => hook.result.current.decide(item, false, false));
    await waitFor(() => expect(hook.result.current.state.ui.P1?.outcome).toBe('denied'));
    expect(api.decideApproval).toHaveBeenCalledWith('P1', { approve: false, actionHash: 'h-P1' });
    expect(api.decideApproval.mock.calls[0][1]).not.toHaveProperty('alwaysAllow');
  });

  it('stores ruleError on the card', async () => {
    const { api, hook } = setup();
    api.decideApproval.mockResolvedValue({ approved: true, ruleId: null, ruleError: 'nope' });
    const item = await loaded(hook);
    act(() => hook.result.current.decide(item, true, true));
    await waitFor(() => expect(hook.result.current.state.ui.P1?.ruleError).toBe('nope'));
  });

  it('keeps a submitting card through a refetch and resolves it afterwards', async () => {
    const { api, hook } = setup();
    let finish: (value: unknown) => void = () => undefined;
    api.decideApproval.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const item = await loaded(hook);
    act(() => hook.result.current.decide(item, true, false));
    api.listApprovals.mockResolvedValue({ approvals: [], nextAfter: null });
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(api.listApprovals).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(hook.result.current.state.approvals).toHaveLength(1);
    await act(async () => finish({ approved: true, ruleId: null }));
    expect(hook.result.current.state.ui.P1?.outcome).toBe('approved');
    expect(hook.result.current.state.approvals).toHaveLength(1);
  });

  it('asks for step-up, calls stepUp and marks verified after return', async () => {
    const { api, stepUp, hook } = setup();
    api.decideApproval.mockRejectedValue(new ApiError(403, 'step_up_required'));
    const item = await loaded(hook);
    act(() => hook.result.current.decide(item, true, false));
    await waitFor(() => expect(hook.result.current.state.ui.P1?.phase).toBe('step_up_required'));
    act(() => hook.result.current.verify(item));
    expect(stepUp).toHaveBeenCalledWith({
      approvalId: 'P1',
      threadId: 'TH',
      agentId: 'A',
    });
    act(() => hook.result.current.markVerified('P1'));
    expect(hook.result.current.state.ui.P1?.phase).toBe('verified');
  });

  it.each([
    ['approval_expired', 'expired'],
    ['already_decided', 'decided'],
  ])('409 %s refetches and resolves as %s', async (reason, outcome) => {
    const { api, hook } = setup();
    api.decideApproval.mockRejectedValue(new ApiError(409, 'conflict', reason));
    const item = await loaded(hook);
    api.listApprovals.mockResolvedValue({ approvals: [], nextAfter: null });
    act(() => hook.result.current.decide(item, true, false));
    await waitFor(() => expect(hook.result.current.state.ui.P1?.outcome).toBe(outcome));
    expect(api.listApprovals).toHaveBeenCalledTimes(2);
    expect(hook.result.current.state.approvals).toHaveLength(1);
  });

  it('reports an unauthorized load', async () => {
    const { api, onUnauthorized } = setup();
    api.listApprovals.mockRejectedValue(new ApiError(401, 'unauthorized'));
    renderHook(() =>
      useApprovals({ api: api as never, threadId: 'X', stepUp: jest.fn(), onUnauthorized }),
    );
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});
