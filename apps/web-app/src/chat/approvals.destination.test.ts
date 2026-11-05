import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError, type Approval } from '../api';
import { RESOLVED_LINGER_MS, groupApprovals, useApprovals } from './approvals';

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
  return { api, hook };
}

describe('destination-gate approvals', () => {
  const marked = (id: string, extra: Partial<Approval> = {}): Approval => ({
    ...approval(id),
    destinationGate: true,
    runId: 'R1',
    ...extra,
  });

  async function setupMarked(rows: Approval[]) {
    const ctx = setup();
    ctx.api.listApprovals.mockResolvedValue({ approvals: rows, nextAfter: null });
    act(() => ctx.hook.result.current.refresh());
    await waitFor(() => {
      const shown = ctx.hook.result.current.state.approvals;
      expect(shown).toHaveLength(rows.length);
      expect(shown[0].destinationGate).toBe(rows[0].destinationGate);
    });
    return ctx;
  }

  it.each(['once', 'run'] as const)('sends scope %s for a marked approval', async (scope) => {
    const { api, hook } = await setupMarked([marked('P1')]);
    act(() =>
      hook.result.current.decide(hook.result.current.state.approvals[0], true, false, scope),
    );
    await waitFor(() => expect(hook.result.current.state.ui.P1?.outcome).toBe('approved'));
    expect(api.decideApproval).toHaveBeenCalledWith('P1', {
      approve: true,
      actionHash: 'h-P1',
      scope,
    });
  });

  it('never sends a scope for an unmarked approval', async () => {
    const { api, hook } = await setupMarked([approval('P1')]);
    act(() =>
      hook.result.current.decide(hook.result.current.state.approvals[0], true, true, 'run'),
    );
    await waitFor(() => expect(hook.result.current.state.ui.P1?.outcome).toBe('approved'));
    expect(api.decideApproval).toHaveBeenCalledWith('P1', {
      approve: true,
      actionHash: 'h-P1',
      alwaysAllow: true,
    });
  });

  it.each([
    'run_scope_high_risk',
    'run_scope_needs_host',
    'run_scope_needs_run',
    'run_scope_not_enforcing',
    'host_not_exact',
  ])('keeps the card open and marks it once-only on a %s refusal', async (reason) => {
    const { api, hook } = await setupMarked([marked('P1')]);
    api.decideApproval.mockRejectedValue(new ApiError(409, 'conflict', reason));
    act(() =>
      hook.result.current.decide(hook.result.current.state.approvals[0], true, false, 'run'),
    );
    await waitFor(() => expect(hook.result.current.state.ui.P1?.phase).toBe('error'));
    expect(hook.result.current.state.ui.P1).toMatchObject({ onlyOnce: true });
    expect(hook.result.current.state.ui.P1?.reason).toMatch(/only be once/);
    expect(api.decideApproval).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state.approvals).toHaveLength(1);
  });

  it('does not name a button an egress card lacks when its run grant is refused', async () => {
    const action = { toolRef: 'magnet.egress', destination: 'egress:a.example.com', arguments: {} };
    const { api, hook } = await setupMarked([marked('P1', { action })]);
    api.decideApproval.mockRejectedValue(new ApiError(409, 'conflict', 'run_scope_not_enforcing'));
    act(() =>
      hook.result.current.decide(hook.result.current.state.approvals[0], true, false, 'run'),
    );
    await waitFor(() => expect(hook.result.current.state.ui.P1?.phase).toBe('error'));
    const ui = hook.result.current.state.ui.P1;
    expect(ui).toMatchObject({ onlyOnce: true });
    expect(ui?.reason).toMatch(/no longer available/);
    expect(ui?.reason).not.toMatch(/Approve/);
  });

  it('decides each row with its own hash and lets one failure leave the other result', async () => {
    const { api, hook } = await setupMarked([marked('P1'), marked('P2')]);
    api.decideApproval.mockImplementation((id: string) =>
      id === 'P2'
        ? Promise.reject(new ApiError(409, 'conflict', 'approval_expired'))
        : Promise.resolve({ approved: true, ruleId: null }),
    );
    act(() =>
      hook.result.current.state.approvals.forEach((row) =>
        hook.result.current.decide(row, true, false, 'once'),
      ),
    );
    await waitFor(() => expect(hook.result.current.state.ui.P2?.outcome).toBe('expired'));
    expect(hook.result.current.state.ui.P1?.outcome).toBe('approved');
    expect(api.decideApproval).toHaveBeenCalledWith(
      'P1',
      expect.objectContaining({ actionHash: 'h-P1' }),
    );
    expect(api.decideApproval).toHaveBeenCalledWith(
      'P2',
      expect.objectContaining({ actionHash: 'h-P2' }),
    );
  });
});

describe('groupApprovals', () => {
  const row = (id: string, extra: Partial<Approval> = {}): Approval => ({
    ...approval(id),
    ...extra,
  });

  it('merges marked approvals of one run at the first one, in order', () => {
    const list = [
      row('A', { destinationGate: true, runId: 'R1' }),
      row('B'),
      row('C', { destinationGate: true, runId: 'R1' }),
      row('D', { destinationGate: true, runId: 'R2' }),
    ];
    const groups = groupApprovals(list);
    expect(groups.map((g) => g.map((a) => a.id))).toEqual([['A', 'C'], ['B'], ['D']]);
  });

  it.each([
    ['unmarked, same run', { runId: 'R1' }],
    ['marked without a run', { destinationGate: true, runId: null }],
    ['marked with an empty run', { destinationGate: true, runId: '' }],
  ])('keeps %s approvals on their own', (_name, extra) => {
    const groups = groupApprovals([row('A', extra), row('B', extra)]);
    expect(groups.map((g) => g.length)).toEqual([1, 1]);
  });

  describe('focus', () => {
    afterEach(() => {
      document.body.innerHTML = '';
    });

    it('keeps focus while a merged card still holds another row', async () => {
      jest.useFakeTimers();
      const { api, hook } = setup();
      const rows = ['P1', 'P2'].map((id) => ({
        ...approval(id),
        destinationGate: true,
        runId: 'R',
      }));
      api.listApprovals.mockResolvedValue({ approvals: rows, nextAfter: null });
      document.body.innerHTML =
        '<article id="approval-group-P1"><section id="approval-P1" data-approval-row></section>' +
        '<section id="approval-P2" data-approval-row></section><button>Deny</button></article>' +
        '<textarea aria-label="Message"></textarea>';
      document.querySelector('button')?.focus();
      await act(async () => hook.result.current.refresh());
      await act(async () =>
        hook.result.current.decide(hook.result.current.state.approvals[0], true, false, 'once'),
      );
      await act(async () => void jest.advanceTimersByTime(RESOLVED_LINGER_MS));
      expect(document.activeElement).toBe(document.querySelector('button'));
      jest.useRealTimers();
    });

    it('moves focus to the composer when the last row of a merged card leaves', async () => {
      jest.useFakeTimers();
      const { api, hook } = setup();
      const rows = [{ ...approval('P1'), destinationGate: true, runId: 'R' }];
      api.listApprovals.mockResolvedValue({ approvals: rows, nextAfter: null });
      document.body.innerHTML =
        '<article id="approval-group-P1"><section id="approval-P1" data-approval-row></section>' +
        '<button>Deny</button></article><textarea aria-label="Message"></textarea>';
      document.querySelector('button')?.focus();
      await act(async () => hook.result.current.refresh());
      await act(async () =>
        hook.result.current.decide(hook.result.current.state.approvals[0], true, false, 'once'),
      );
      await act(async () => void jest.advanceTimersByTime(RESOLVED_LINGER_MS));
      expect(document.activeElement).toBe(document.querySelector('textarea'));
      jest.useRealTimers();
    });
  });
});
