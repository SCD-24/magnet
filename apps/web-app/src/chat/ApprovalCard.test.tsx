import { fireEvent, render, screen } from '@testing-library/react';
import type { Approval } from '../api';
import { ApprovalCard, MAX_ARGUMENT_ROWS } from './ApprovalCard';
import type { CardUi } from './approvals';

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

function setup(ui: CardUi = { phase: 'idle' }, approval = APPROVAL) {
  const onDecide = jest.fn();
  const onVerify = jest.fn();
  render(
    <ul>
      <ApprovalCard
        approval={approval}
        ui={ui}
        handle="@atlas"
        onDecide={onDecide}
        onVerify={onVerify}
        now={NOW}
      />
    </ul>,
  );
  return { onDecide, onVerify };
}

describe('ApprovalCard', () => {
  it('renders the action details', () => {
    setup();
    expect(screen.getByRole('heading', { name: 'Needs your approval' })).toBeInTheDocument();
    expect(screen.getByText('mail.send')).toBeInTheDocument();
    expect(screen.getByText(/bob@example.com/)).toBeInTheDocument();
    expect(screen.getByText('subject')).toBeInTheDocument();
    expect(screen.getByText(/cannot be undone/)).toBeInTheDocument();
    expect(screen.getByText(/in 10 minutes/)).toBeInTheDocument();
  });

  it('calls onDecide for Approve and Deny', () => {
    const { onDecide } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onDecide).toHaveBeenNthCalledWith(1, true, false);
    expect(onDecide).toHaveBeenNthCalledWith(2, false, false);
  });

  it('passes alwaysAllow from the labelled checkbox', () => {
    const { onDecide } = setup();
    fireEvent.click(screen.getByLabelText('Always allow this for @atlas'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenCalledWith(true, true);
  });

  it('shows the step-up prompt and calls onVerify', () => {
    const { onVerify } = setup({ phase: 'step_up_required' });
    expect(screen.getByText("Confirm it's you to approve this action")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Verify and approve' }));
    expect(onVerify).toHaveBeenCalled();
  });

  it.each([
    ['approved', 'Approved'],
    ['denied', 'Denied'],
  ] as const)('shows %s as resolved text without buttons', (outcome, text) => {
    setup({ phase: 'resolved', outcome });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('disables the buttons and says Approving… while submitting', () => {
    setup({ phase: 'submitting' });
    expect(screen.getByRole('button', { name: 'Approving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
  });

  it('announces status and errors in a polite live region', () => {
    setup({ phase: 'error', reason: 'Could not record your decision. Try again.' });
    const text = screen.getByText('Could not record your decision. Try again.');
    expect(text.closest('[aria-live="polite"]')).not.toBeNull();
  });

  it('keeps real buttons focusable for keyboard use', () => {
    setup();
    const approve = screen.getByRole('button', { name: 'Approve' });
    approve.focus();
    expect(approve).toHaveFocus();
    expect(approve.tagName).toBe('BUTTON');
  });

  it('shows the ruleError note after Approved inside the live region', () => {
    setup({ phase: 'resolved', outcome: 'approved', ruleError: 'x' });
    const note = screen.getByText(/Always allow couldn't be saved/);
    expect(note.closest('[aria-live="polite"]')).toHaveTextContent('Approved');
  });

  it.each([
    ['null', null, 'null'],
    ['an array', [1, 2], '[ 1, 2 ]'],
  ])('renders %s arguments as JSON without throwing', (_name, args, json) => {
    setup(undefined, { ...APPROVAL, action: { ...APPROVAL.action, arguments: args as never } });
    expect(screen.getByText(json, { selector: 'pre' })).toBeInTheDocument();
  });

  it('collapses long arguments behind Show all arguments', () => {
    const args = Object.fromEntries(
      Array.from({ length: MAX_ARGUMENT_ROWS + 3 }, (_, i) => [`k${i}`, i]),
    );
    setup(undefined, { ...APPROVAL, action: { ...APPROVAL.action, arguments: args } });
    expect(screen.queryByText(`k${MAX_ARGUMENT_ROWS}`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all arguments' }));
    expect(screen.getByText(`k${MAX_ARGUMENT_ROWS}`)).toBeInTheDocument();
  });
});
