import { fireEvent, render, screen } from '@testing-library/react';
import type { Approval } from '../api';
import { ApprovalCards } from './ApprovalCards';
import type { Approvals } from './approvals';

describe('approval cards', () => {
  const AGENTS = [{ id: 'A1', handle: 'atlas', status: 'active' }];
  const make = (id: string, extra: Partial<Approval> = {}): Approval => ({
    id,
    taskId: 'T',
    agentId: 'A1',
    threadId: 'TH',
    action: { toolRef: 'http.post', destination: 'https://api.example.com/x', arguments: {} },
    riskClass: 'read',
    actionHash: `HASH-${id}`,
    status: 'pending',
    expiresAt: '2030-01-01T00:10:00Z',
    decidedAt: null,
    ...extra,
  });
  const controller = (list: Approval[]): Approvals => ({
    state: { approvals: list, ui: {} },
    refresh: jest.fn(),
    decide: jest.fn(),
    verify: jest.fn(),
    markVerified: jest.fn(),
    dismiss: jest.fn(),
  });

  it('merges one reply into one card and decides each row with its own approval', () => {
    const list = [
      make('P1', { destinationGate: true, runId: 'R' }),
      make('P2'),
      make('P3', { destinationGate: true, runId: 'R' }),
    ];
    const approvals = controller(list);
    render(
      <ul>
        <ApprovalCards approvals={approvals} agents={AGENTS} />
      </ul>,
    );
    expect(screen.getAllByRole('article')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Approve once' }));
    expect(approvals.decide).toHaveBeenCalledTimes(2);
    expect(approvals.decide).toHaveBeenCalledWith(list[0], true, false, 'once');
    expect(approvals.decide).toHaveBeenCalledWith(list[2], true, false, 'once');
  });

  it('keeps unmarked approvals as separate cards with Always allow', () => {
    const approvals = controller([make('P1', { runId: 'R' }), make('P2', { runId: 'R' })]);
    render(
      <ul>
        <ApprovalCards approvals={approvals} agents={AGENTS} />
      </ul>,
    );
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getAllByLabelText('Always allow this for @atlas')).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0]);
    expect(approvals.decide).toHaveBeenCalledWith(expect.anything(), true, false);
  });
});
