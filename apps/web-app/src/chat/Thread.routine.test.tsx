import { fireEvent, render, screen } from '@testing-library/react';
import type { Turn } from './chatState';
import { Thread } from './Thread';

const AGENTS = [{ id: 'A1', handle: 'atlas', status: 'active' }];

describe('Thread routine delivery', () => {
  const routine = { id: 'RT1', name: 'Daily digest', runThreadId: 'TH-RUN', replyEventId: 'R9' };
  const delivered = (text: string) =>
    ({ id: 'D1', role: 'agent', text, agentId: 'A1', routine }) as Turn;

  it('labels the reply, strips the copied prefix and opens the run thread at the reply', () => {
    const onOpenAgentChat = jest.fn();
    const turn = delivered('Routine: Daily digest\n\nall quiet');
    const { container } = render(
      <Thread turns={[turn]} agents={AGENTS} onOpenAgentChat={onOpenAgentChat} />,
    );
    expect(container.querySelector('.turn-routine')).toHaveTextContent('Routine: Daily digest');
    expect(container.querySelector('.turn-bubble')).toHaveTextContent(/^all quiet$/);
    fireEvent.click(screen.getByRole('button', { name: 'View run of routine Daily digest' }));
    expect(onOpenAgentChat).toHaveBeenCalledWith({
      agentId: 'A1',
      threadId: 'TH-RUN',
      messageId: 'R9',
    });
  });

  it('keeps text without the exact prefix and shows no link without onOpenAgentChat', () => {
    const { container } = render(
      <Thread turns={[delivered('Routine: Other\n\nhi')]} agents={AGENTS} />,
    );
    expect(container.querySelector('.turn-bubble')).toHaveTextContent('Routine: Other hi');
    expect(container.querySelector('.turn-routine')).toHaveTextContent('Routine: Daily digest');
    expect(screen.queryByRole('button', { name: /View run/ })).not.toBeInTheDocument();
  });

  it('shows no routine label on a plain reply', () => {
    const turn = { id: 'a1', role: 'agent', text: 'Routine: x\n\nhi', agentId: 'A1' } as Turn;
    const { container } = render(<Thread turns={[turn]} agents={AGENTS} />);
    expect(container.querySelector('.turn-routine')).toBeNull();
    expect(container.querySelector('.turn-bubble')).toHaveTextContent('Routine: x hi');
  });

  it('focuses the reply turn the run link points at', () => {
    Element.prototype.scrollIntoView = jest.fn();
    const turn = { id: 'R9', role: 'agent', text: 'all quiet', agentId: 'A1' } as Turn;
    render(<Thread turns={[turn]} agents={AGENTS} focusMessageId="R9" />);
    expect(document.getElementById('agent-message-R9')).toHaveFocus();
    expect(document.getElementById('agent-message-R9')).toHaveClass('turn-agent');
  });
});
