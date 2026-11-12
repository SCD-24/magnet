import { render, screen } from '@testing-library/react';
import type { Approval } from '../api';
import { ApprovalCard } from './ApprovalCard';

const NOW = Date.parse('2030-01-01T00:00:00Z');

const APPROVAL: Approval = {
  id: 'P1',
  taskId: 'T',
  agentId: 'A',
  threadId: 'TH',
  action: { toolRef: 'mail.send', destination: 'bob@example.com', arguments: { subject: 'Hi' } },
  riskClass: 'write_irreversible',
  actionHash: 'h',
  status: 'pending',
  expiresAt: '2030-01-01T00:10:00Z',
  decidedAt: null,
};

function setup(approval: Approval) {
  render(
    <ul>
      <ApprovalCard
        approval={approval}
        ui={{ phase: 'idle' }}
        handle="@atlas"
        onDecide={jest.fn()}
        onVerify={jest.fn()}
        now={NOW}
      />
    </ul>,
  );
}

describe('ApprovalCard sub-agent line', () => {
  it('names the sub-agent that requested the approval', () => {
    setup({ ...APPROVAL, sub_agent: { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', name: 'researcher' } });
    expect(screen.getByText('Requested by sub-agent researcher of @atlas')).toBeInTheDocument();
  });

  it.each([undefined, null])('shows no sub-agent line when sub_agent is %s', (sub_agent) => {
    setup({ ...APPROVAL, sub_agent });
    expect(screen.queryByText(/Requested by sub-agent/)).not.toBeInTheDocument();
  });
});
