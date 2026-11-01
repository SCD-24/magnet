import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentMessageCard } from './AgentMessageCard';
import type { Turn } from './chatState';

const AGENTS: Agent[] = [
  { id: 'A1', handle: 'alice', status: 'active' },
  { id: 'A2', handle: '@bob', status: 'active' },
];
const AT = '2026-01-02T03:04:05.000Z';

function turn(id: string, text: string, over: Partial<Turn> = {}): Turn {
  return {
    id,
    role: 'agent-message',
    text,
    senderAgentId: 'A1',
    recipientAgentId: 'A2',
    hop: 0,
    kind: 'delegation',
    correlationId: 'C1',
    threadId: 'TH1',
    senderThreadId: 'TH2',
    at: AT,
    ...over,
  };
}

function renderCard(root: Turn, replies: Turn[] = [], props = {}) {
  return render(
    <ol>
      <AgentMessageCard chain={{ root, replies }} agents={AGENTS} {...props} />
    </ol>,
  );
}

function replies(count: number): Turn[] {
  return Array.from({ length: count }, (_, i) =>
    turn(`R${String(i + 1)}`, `reply ${String(i + 1)}`, {
      senderAgentId: 'A2',
      recipientAgentId: 'A1',
      kind: 'handoff',
    }),
  );
}

function replyItems(): HTMLElement[] {
  return within(screen.getByRole('list', { name: 'Replies' })).getAllByRole('listitem');
}

function mockOverflow(scrollHeight: number, clientHeight: number) {
  const scroll = jest
    .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    .mockReturnValue(scrollHeight);
  const client = jest
    .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
    .mockReturnValue(clientHeight);
  return () => {
    scroll.mockRestore();
    client.mockRestore();
  };
}

describe('AgentMessageCard', () => {
  it('names sender, verb and recipient with a logo at each end', () => {
    const { container } = renderCard(turn('M1', 'please review'));
    const header = container.querySelector('.agent-message-header');
    expect(header).toHaveTextContent('@alice delegated to @bob');
    expect(header?.querySelectorAll('.agent-avatar')).toHaveLength(2);
  });

  it('uses the handoff verb for a room handoff', () => {
    const { container } = renderCard(turn('M1', 'x', { kind: 'handoff' }));
    expect(container.querySelector('.agent-message-header')).toHaveTextContent('handed off to');
  });

  it('reads a delegation result as "Result from" the sender', () => {
    const { container } = renderCard(
      turn('M1', 'done', {
        kind: 'delegation_result',
        senderAgentId: 'A2',
        recipientAgentId: 'A1',
      }),
    );
    expect(container.querySelector('.agent-message-header')).toHaveTextContent('Result from @bob');
    expect(container.querySelector('.agent-message-header')).not.toHaveTextContent('@alice');
  });

  it('labels a reply and a plain message', () => {
    const reply = renderCard(turn('M1', 'x', { kind: 'reply', inReplyTo: 'M0' }));
    expect(reply.container.querySelector('.agent-message-header')).toHaveTextContent(
      '@alice replied to @bob',
    );
    reply.unmount();
    const plain = renderCard(turn('M2', 'x', { kind: 'message' }));
    expect(plain.container.querySelector('.agent-message-header')).toHaveTextContent(
      '@alice messaged @bob',
    );
  });

  it('keeps "Result from" on a result inside a chain and "replied to" on other replies', () => {
    renderCard(turn('M1', 'go'), [
      turn('R1', 'ok', { kind: 'delegation_result', senderAgentId: 'A2', recipientAgentId: 'A1' }),
      turn('R2', 'more', { kind: 'message', senderAgentId: 'A2', recipientAgentId: 'A1' }),
    ]);
    const [first, second] = replyItems();
    expect(first.querySelector('.agent-message-header')).toHaveTextContent('Result from @bob');
    expect(second.querySelector('.agent-message-header')).toHaveTextContent(
      '@bob replied to @alice',
    );
  });

  it('falls back to a neutral label for unknown agents', () => {
    const { container } = renderCard(
      turn('M1', 'hi', { senderAgentId: 'zz', recipientAgentId: 'yy' }),
    );
    expect(container.querySelector('.agent-message-header')).toHaveTextContent(
      'an agent delegated to an agent',
    );
    expect(screen.queryByRole('button', { name: /chat/ })).not.toBeInTheDocument();
  });

  it('shows the time and wires the link to the sender chat', () => {
    const onOpenChat = jest.fn();
    const { container } = renderCard(turn('M1', 'go'), [], { onOpenChat });
    expect(container.querySelector('time')).toHaveAttribute('dateTime', AT);
    fireEvent.click(screen.getByRole('button', { name: "View @alice's chat" }));
    expect(onOpenChat).toHaveBeenCalledWith({ agentId: 'A1', threadId: 'TH2', messageId: 'M1' });
  });

  it.each([
    ['is unknown', undefined],
    ['is the open thread', 'TH1'],
  ])('has no chat link when the sender thread %s', (_label, senderThreadId) => {
    renderCard(turn('M1', 'go', { senderThreadId }), [], { onOpenChat: jest.fn() });
    expect(screen.queryByRole('button', { name: /chat$/ })).not.toBeInTheDocument();
  });

  it('has no chat link without a callback', () => {
    renderCard(turn('M1', 'go'));
    expect(screen.queryByRole('button', { name: /chat/ })).not.toBeInTheDocument();
  });

  it('offers Show more only when the clamped text overflows, and toggles it', () => {
    const { unmount } = renderCard(turn('M1', 'short'));
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
    unmount();
    const restore = mockOverflow(120, 72);
    renderCard(turn('M1', 'long long long'));
    const more = screen.getByRole('button', { name: 'Show more' });
    const text = screen.getByText('long long long');
    expect(text).toHaveClass('agent-message-clamped');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more.getAttribute('aria-controls')).toBe(text.id);
    fireEvent.click(more);
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(text).not.toHaveClass('agent-message-clamped');
    restore();
  });

  it.each([
    '<script>alert(1)</script>',
    '[x](javascript:alert(1))',
    '<img src=x onerror=alert(1)>',
    '`code` and **bold**',
  ])('renders hostile text %j literally', (hostile) => {
    const { container } = renderCard(turn('M1', hostile));
    const text = container.querySelector('.agent-message-text');
    expect(text?.textContent).toBe(hostile);
    expect(container.querySelector('script, img[onerror], a, code, strong, iframe')).toBeNull();
    expect(text?.children).toHaveLength(0);
  });

  it('shows up to two replies in an indented chain without a collapse control', () => {
    const { container } = renderCard(turn('M1', 'root'), replies(2));
    const chain = within(screen.getByRole('list', { name: 'Replies' }));
    expect(chain.getAllByRole('listitem')).toHaveLength(2);
    expect(container.querySelector('.agent-message-chain')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /more repl/ })).not.toBeInTheDocument();
    expect(container.querySelectorAll('.agent-message-header')[1]).toHaveTextContent(
      '@bob replied to @alice',
    );
  });

  it('collapses past two replies and expands on demand', () => {
    renderCard(turn('M1', 'root'), replies(5));
    expect(replyItems()).toHaveLength(2);
    const more = screen.getByRole('button', { name: 'Show 3 more replies' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(replyItems()).toHaveLength(5);
    const hide = screen.getByRole('button', { name: 'Hide replies' });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(hide);
    expect(replyItems()).toHaveLength(2);
  });

  it('uses the singular for one hidden reply', () => {
    renderCard(turn('M1', 'root'), replies(3));
    expect(screen.getByRole('button', { name: 'Show 1 more reply' })).toBeInTheDocument();
  });

  it('starts expanded when the focused message is a collapsed reply', () => {
    const { container } = renderCard(turn('M1', 'root'), replies(5), { focusMessageId: 'R5' });
    expect(replyItems()).toHaveLength(5);
    expect(container.querySelector('#agent-message-R5')).not.toBeNull();
  });
});
