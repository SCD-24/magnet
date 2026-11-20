import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { Api, Approval } from '../api';
import { ApprovalCard } from './ApprovalCard';
import { ApprovalCards } from './ApprovalCards';
import { useApprovals, type Approvals } from './approvals';
import { MERGE_PR_NOTE, OPEN_PR_NOTE } from './PrApprovalNote';

const NOW = Date.parse('2030-01-01T00:00:00Z');
const BASE: Approval = {
  id: 'P1',
  taskId: 'T',
  agentId: 'A',
  threadId: 'TH',
  action: { toolRef: 'git.open_pr', destination: 'git.example.org', arguments: { title: 'Fix' } },
  riskClass: 'write_reversible',
  actionHash: 'h',
  status: 'pending',
  expiresAt: '2030-01-01T00:10:00Z',
  decidedAt: null,
};
const OPEN: Approval = { ...BASE, prStage: 'open_pr', prAskOnce: true };
const ASK_ME = 'Ask me every time';
const NO_ASK = 'Do not ask when the checks and the review passed';

function setup(approval: Approval) {
  const onDecide = jest.fn();
  render(
    <ul>
      <ApprovalCard
        approval={approval}
        ui={{ phase: 'idle' }}
        handle="@atlas"
        onDecide={onDecide}
        onVerify={jest.fn()}
        now={NOW}
      />
    </ul>,
  );
  return onDecide;
}

describe('PrApprovalNote on an ApprovalCard', () => {
  it('says nothing about pull requests for an approval with no prStage', () => {
    setup(BASE);
    expect(screen.queryByText(OPEN_PR_NOTE)).toBeNull();
    expect(screen.queryByText(MERGE_PR_NOTE)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('says opening always asks, and offers the choice with the first one chosen', () => {
    setup(OPEN);
    expect(screen.getByText(OPEN_PR_NOTE)).toHaveTextContent(
      'Opening a pull request always asks you, unless you chose otherwise.',
    );
    const group = screen.getByRole('group', { name: 'Next time:' });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: ASK_ME })).toBeChecked();
    expect(screen.getByRole('radio', { name: NO_ASK })).not.toBeChecked();
  });

  it('shows no choice for an open_pr approval that is not ask-once', () => {
    setup({ ...OPEN, prAskOnce: false });
    expect(screen.getByText(OPEN_PR_NOTE)).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('shows no choice for a merge, even when ask-once is set', () => {
    setup({ ...OPEN, prStage: 'merge_pr' });
    expect(screen.getByText(MERGE_PR_NOTE)).toHaveTextContent(
      'Merging a pull request always asks you.',
    );
    expect(screen.queryByText(OPEN_PR_NOTE)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('sends the default choice on Approve, and the changed choice after a change', () => {
    const onDecide = setup(OPEN);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenLastCalledWith(true, false, 'ask');
    fireEvent.click(screen.getByRole('radio', { name: NO_ASK }));
    expect(screen.getByRole('radio', { name: NO_ASK })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenLastCalledWith(true, false, 'auto');
  });

  it('sends no choice on Deny, nor on Approve of a merge', () => {
    const onDecide = setup(OPEN);
    fireEvent.click(screen.getByRole('radio', { name: NO_ASK }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onDecide).toHaveBeenLastCalledWith(false, false);
    const merge = setup({ ...OPEN, id: 'P2', prStage: 'merge_pr' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[1] as HTMLElement);
    expect(merge).toHaveBeenLastCalledWith(true, false);
  });
});

describe('the choice on its way to the server', () => {
  it('ApprovalCards passes the choice of the card to decide, and none for a merge', () => {
    const decide = jest.fn();
    const approvals = { state: { approvals: [OPEN], ui: {} }, decide } as unknown as Approvals;
    render(
      <ul>
        <ApprovalCards approvals={approvals} agents={[]} />
      </ul>,
    );
    fireEvent.click(screen.getByRole('radio', { name: NO_ASK }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(decide).toHaveBeenLastCalledWith(OPEN, true, false, undefined, 'auto');
  });

  it('useApprovals posts prAnswer with an approval and never with a denial', async () => {
    const decideApproval = jest.fn().mockResolvedValue({ approved: true, ruleId: null });
    const listApprovals = jest.fn().mockResolvedValue({ approvals: [], nextAfter: null });
    const api = { listApprovals, decideApproval } as unknown as Api;
    const deps = { api, threadId: 'TH', stepUp: jest.fn(), onUnauthorized: jest.fn() };
    const { result } = renderHook(() => useApprovals(deps));
    await act(async () => result.current.decide(OPEN, true, false, undefined, 'auto'));
    expect(decideApproval).toHaveBeenLastCalledWith('P1', {
      approve: true,
      actionHash: 'h',
      alwaysAllow: false,
      prAnswer: 'auto',
    });
    await act(async () => result.current.decide(OPEN, false, false, undefined, 'auto'));
    expect(decideApproval).toHaveBeenLastCalledWith('P1', { approve: false, actionHash: 'h' });
    await act(async () => result.current.decide(OPEN, true, false));
    expect(decideApproval).toHaveBeenLastCalledWith('P1', {
      approve: true,
      actionHash: 'h',
      alwaysAllow: false,
    });
  });
});
