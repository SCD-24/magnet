import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { DROP_NOTE_TEXT, type Turn } from './chatState';
import { Thread } from './Thread';
import type { Agent } from '../api';

const TURN = { id: 't1', role: 'user', text: 'hello there' } as Turn;
const EMPTY = <p>Say hi</p>;

describe('Thread', () => {
  it('renders the list of turns by default', () => {
    render(<Thread turns={[TURN]} agents={[]} />);
    expect(screen.getByRole('list', { name: 'Conversation' })).toBeInTheDocument();
    expect(screen.getByText('hello there')).toBeInTheDocument();
  });

  it('shows a loading status and no list while loading', () => {
    render(<Thread turns={[]} agents={[]} status="loading" />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading messages…');
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('shows an alert whose Retry calls onRetry on error', () => {
    const onRetry = jest.fn();
    render(<Thread turns={[]} agents={[]} status="error" onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load this conversation.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders the empty node only when ready with no turns', () => {
    render(<Thread turns={[]} agents={[]} empty={EMPTY} />);
    expect(screen.getByText('Say hi')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('hides the empty node when a turn is present', () => {
    render(<Thread turns={[TURN]} agents={[]} empty={EMPTY} />);
    expect(screen.queryByText('Say hi')).not.toBeInTheDocument();
    expect(screen.getByText('hello there')).toBeInTheDocument();
  });

  describe('message bubbles', () => {
    const AGENTS = [{ id: 'A1', handle: 'atlas', status: 'active' }];
    const AT = '2026-01-02T03:04:05.000Z';
    const user = (id: string, text: string) => ({ id, role: 'user', text }) as Turn;

    it('renders a user bubble without an author line', () => {
      render(<Thread turns={[TURN]} agents={AGENTS} />);
      const item = screen.getByText('hello there').closest('li');
      expect(item).toHaveClass('turn-user');
      expect(item?.querySelector('.turn-author')).toBeNull();
      expect(item?.querySelector('.turn-bubble')).toHaveTextContent('hello there');
    });

    it('renders an agent bubble with the handle, avatar and a time element', () => {
      const turn = { id: 'a1', role: 'agent', text: 'on it', agentId: 'A1', at: AT } as Turn;
      render(<Thread turns={[turn]} agents={AGENTS} />);
      const item = screen.getByText('on it').closest('li');
      expect(item).toHaveClass('turn-agent');
      expect(item?.querySelector('img.agent-avatar')).not.toBeNull();
      expect(item?.querySelector('.turn-author')).toHaveTextContent('@atlas');
      expect(item?.querySelector('time')).toHaveAttribute('dateTime', AT);
    });

    it('omits the time when the agent turn has none or an invalid one', () => {
      const turns = [
        { id: 'a1', role: 'agent', text: 'one', agentId: 'A1' },
        { id: 'a2', role: 'agent', text: 'two', agentId: 'A1', at: 'not a date' },
      ] as Turn[];
      const { container } = render(<Thread turns={turns} agents={AGENTS} />);
      expect(container.querySelector('time')).toBeNull();
    });

    it('renders inline and fenced code inside the bubble', () => {
      const text = 'run `ls` then:\n```\necho hi\n```';
      const turn = { id: 'a1', role: 'agent', text, agentId: 'A1' } as Turn;
      const { container } = render(<Thread turns={[turn]} agents={AGENTS} />);
      expect(container.querySelector('code.turn-code-inline')).toHaveTextContent('ls');
      expect(container.querySelector('pre.turn-code')).toHaveTextContent('echo hi');
    });

    it('renders an agent reply as markdown but keeps user text literal', () => {
      const turns = [
        { id: 'u1', role: 'user', text: 'is *this* literal?' },
        { id: 'a1', role: 'agent', text: '**bold** and\n\n- one\n- two', agentId: 'A1' },
      ] as Turn[];
      const { container } = render(<Thread turns={turns} agents={AGENTS} />);
      const userBubble = container.querySelector('.turn-user .turn-bubble');
      expect(userBubble).toHaveTextContent('is *this* literal?');
      expect(userBubble?.querySelector('em')).toBeNull();
      const agentBubble = container.querySelector('.turn-agent .turn-bubble');
      expect(agentBubble?.querySelector('strong')).toHaveTextContent('bold');
      expect(agentBubble?.querySelectorAll('li')).toHaveLength(2);
    });

    it('puts Copy reply under each agent bubble, always visible on the latest only', () => {
      const turns = [
        { id: 'a1', role: 'agent', text: 'older', agentId: 'A1' },
        { id: 'u1', role: 'user', text: 'and?' },
        { id: 'a2', role: 'agent', text: 'newest', agentId: 'A1' },
      ] as Turn[];
      const { container } = render(<Thread turns={turns} agents={AGENTS} />);
      const rows = container.querySelectorAll('.turn-agent .reply-actions');
      expect(rows).toHaveLength(2);
      expect(rows[0]).not.toHaveClass('reply-actions-latest');
      expect(rows[1]).toHaveClass('reply-actions-latest');
      expect(container.querySelector('.turn-main > .turn-bubble + .reply-actions')).not.toBeNull();
      expect(container.querySelectorAll('.turn-user .reply-actions')).toHaveLength(0);
    });

    it('announces a copy in the thread live region', async () => {
      const writeText = jest.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      const turn = { id: 'a1', role: 'agent', text: '**hi**', agentId: 'A1' } as Turn;
      render(<Thread turns={[turn]} agents={AGENTS} />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy reply' }));
      });
      expect(writeText).toHaveBeenCalledWith('**hi**');
      const regions = document.querySelectorAll('[aria-live="polite"]');
      expect(regions).toHaveLength(1);
      expect(regions[0]).toHaveTextContent('Copied');
      Reflect.deleteProperty(navigator, 'clipboard');
    });

    it('has no reply actions on error bubbles, the streaming bubble or agent cards', () => {
      const error = { id: 'e1', role: 'error', text: 'Error: boom' } as Turn;
      const card = {
        id: 'm1',
        role: 'agent-message',
        text: 'handoff',
        senderAgentId: 'A1',
        recipientAgentId: 'A1',
        correlationId: 'C1',
        threadId: 'TH',
        kind: 'delegation',
      } as Turn;
      const { container } = render(
        <Thread turns={[TURN, error, card]} agents={AGENTS} streaming={AGENTS[0]} />,
      );
      expect(container.querySelector('.reply-actions')).toBeNull();
    });

    it('shows a typing bubble for the streaming agent, labelled for assistive tech', () => {
      const streaming = AGENTS[0];
      const { container } = render(<Thread turns={[TURN]} agents={AGENTS} streaming={streaming} />);
      const dots = container.querySelector('.turn-streaming .turn-dots');
      expect(dots).toHaveAttribute('role', 'img');
      expect(dots).toHaveAttribute('aria-label', expect.stringMatching(/is thinking/));
      expect(dots?.querySelectorAll('.turn-dot')).toHaveLength(3);
    });

    it('shows no typing bubble when nothing streams', () => {
      const { container } = render(<Thread turns={[TURN]} agents={AGENTS} />);
      expect(container.querySelector('.turn-streaming')).toBeNull();
    });

    it('shows Retry on an error bubble that resends the previous user text', () => {
      const onResend = jest.fn();
      const error = { id: 'e1', role: 'error', text: 'Error: boom' } as Turn;
      const turns = [user('u1', 'first'), user('u2', 'second'), error];
      render(<Thread turns={turns} agents={AGENTS} onResend={onResend} />);
      expect(screen.getByRole('alert')).toHaveTextContent('Error: boom');
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onResend).toHaveBeenCalledTimes(1);
      expect(onResend).toHaveBeenCalledWith('second');
    });

    it('resends the attachments of the previous user turn and shows an attachment-only turn', () => {
      const onResend = jest.fn();
      const attachments = [
        {
          path: 'uploads/T/01JAAAAAAAAAAAAAAAAAAAAAAA-a.png',
          version: 1,
          sha256: 'a'.repeat(64),
          name: 'a.png',
          mediaType: 'image/png',
          size: 5,
        },
      ];
      const error = { id: 'e1', role: 'error', text: 'Error: boom' } as Turn;
      const turns = [{ ...user('u1', ''), attachments }, error];
      const { container } = render(<Thread turns={turns} agents={AGENTS} onResend={onResend} />);
      expect(container.querySelectorAll('.turn-user')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onResend).toHaveBeenCalledWith('', attachments);
    });

    it('shows an attachment-only user turn as its files, with no empty text bubble', () => {
      const attachments = [
        {
          path: 'uploads/T/b',
          version: 1,
          sha256: 'b'.repeat(64),
          name: 'b.pdf',
          mediaType: 'application/pdf',
          size: 5,
        },
      ];
      const { container } = render(
        <Thread turns={[{ ...user('u1', ''), attachments }]} agents={AGENTS} />,
      );
      expect(container.querySelector('.turn-user .turn-bubble')).toBeNull();
      expect(screen.getByRole('list', { name: 'Attachments' })).toHaveTextContent('b.pdf');
    });

    const agentMessage = (id: string, over: Partial<Turn> = {}) =>
      ({
        id,
        role: 'agent-message',
        text: `text ${id}`,
        senderAgentId: 'A1',
        recipientAgentId: 'A2',
        correlationId: 'C1',
        threadId: 'TH',
        senderThreadId: 'TH-SENDER',
        kind: 'delegation',
        ...over,
      }) as Turn;
    const PAIR = [...AGENTS, { id: 'A2', handle: 'orion', status: 'active' }];

    it('renders an agent message card in order between bubbles', () => {
      const agentTurn = { id: 'a1', role: 'agent', text: 'reply', agentId: 'A1' } as Turn;
      const turns = [TURN, agentMessage('m1', { text: 'handoff text' }), agentTurn];
      const { container } = render(<Thread turns={turns} agents={PAIR} />);
      const items = Array.from(container.querySelectorAll('.thread-list > li'));
      expect(items.map((li) => li.className.split(' ')[1])).toEqual([
        'turn-user',
        'turn-agent-message',
        'turn-agent',
      ]);
      expect(items[1].querySelector('.agent-message-header')).toHaveTextContent(
        '@atlas delegated to @orion',
      );
      expect(screen.getByText('handoff text')).toBeVisible();
    });

    it('groups messages sharing a correlation id into one card with a reply chain', () => {
      const turns = [
        agentMessage('m1'),
        TURN,
        agentMessage('m2', { senderAgentId: 'A2', recipientAgentId: 'A1' }),
        agentMessage('m3', { correlationId: 'C2' }),
      ];
      const { container } = render(<Thread turns={turns} agents={PAIR} />);
      expect(container.querySelectorAll('.agent-message-card')).toHaveLength(2);
      const chain = within(screen.getByRole('list', { name: 'Replies' }));
      expect(chain.getByText('text m2')).toBeInTheDocument();
      expect(container.querySelectorAll('.thread-list > li')).toHaveLength(3);
    });

    it('passes the chat link and focuses the focused message', () => {
      const onOpenAgentChat = jest.fn();
      const scrollIntoView = jest.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      render(
        <Thread
          turns={[agentMessage('m1')]}
          agents={PAIR}
          onOpenAgentChat={onOpenAgentChat}
          focusMessageId="m1"
        />,
      );
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
      expect(document.getElementById('agent-message-m1')).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: "View @atlas's chat" }));
      expect(onOpenAgentChat).toHaveBeenCalledWith({
        agentId: 'A1',
        threadId: 'TH-SENDER',
        messageId: 'm1',
      });
    });

    it('disables Retry while a send is in flight', () => {
      const error = { id: 'e1', role: 'error', text: 'Error: boom' } as Turn;
      render(<Thread turns={[TURN, error]} agents={[]} onResend={jest.fn()} resendDisabled />);
      expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
    });

    it('hides Retry without onResend or without a previous user turn', () => {
      const error = { id: 'e1', role: 'error', text: 'Error: boom' } as Turn;
      const { rerender } = render(<Thread turns={[TURN, error]} agents={[]} />);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      rerender(<Thread turns={[error]} agents={[]} onResend={jest.fn()} />);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });
  });

  describe('loop-guard notes', () => {
    it.each(Object.entries(DROP_NOTE_TEXT))('renders a muted line for %s', (reason, text) => {
      const note = { id: `n-${reason}`, role: 'note', text, reason } as Turn;
      render(<Thread turns={[TURN, note]} agents={[]} />);
      const line = screen.getByText(text, { selector: 'li' });
      expect(line).toHaveClass('turn-note');
      expect(line).toHaveAttribute('data-reason', reason);
      expect(line.closest('.turn-bubble')).toBeNull();
      expect(line.previousElementSibling).toHaveClass('turn-user');
    });

    it('keeps the note after the turn it follows and before the next one', () => {
      const note = { id: 'n1', role: 'note', text: DROP_NOTE_TEXT.hop_limit } as Turn;
      const after = { id: 't2', role: 'user', text: 'later' } as Turn;
      render(<Thread turns={[TURN, note, after]} agents={[]} />);
      const items = screen.getAllByRole('listitem').map((li) => li.textContent);
      expect(items.findIndex((t) => t?.includes('Paused after'))).toBe(1);
      expect(items).toHaveLength(3);
    });

    it('announces a pause note once in the live region, not on the row', () => {
      const note = { id: 'n1', role: 'note', text: DROP_NOTE_TEXT.hop_limit, reason: 'hop_limit' };
      render(<Thread turns={[TURN, note as Turn]} agents={[]} />);
      expect(screen.getByText(DROP_NOTE_TEXT.hop_limit, { selector: 'li' })).not.toHaveAttribute(
        'aria-live',
      );
      const regions = document.querySelectorAll('[aria-live="polite"]');
      expect(regions).toHaveLength(1);
      expect(regions[0]).toHaveTextContent(DROP_NOTE_TEXT.hop_limit);
    });

    it.each([
      ['taint_held', "@scout's message to @writer was held because it was based on web content."],
      ['guard_denied', "@scout's message to @writer was blocked by policy."],
      [
        'guard_unavailable',
        "@scout's message to @writer was not delivered because the policy check was unavailable. Mention them again to retry.",
      ],
    ])('names both agents in the %s row and does not announce it', (reason, text) => {
      const agents = [
        { id: 'a1', handle: 'scout' },
        { id: 'a2', handle: 'writer' },
      ] as Agent[];
      const note = {
        id: `n-${reason}`,
        role: 'note',
        text: 'generic',
        reason,
        senderAgentId: 'a1',
        recipientAgentId: 'a2',
      } as Turn;
      render(<Thread turns={[TURN, note]} agents={agents} />);
      const line = screen.getByText(text, { selector: 'li' });
      expect(line).toHaveClass('turn-note');
      expect(line).toHaveAttribute('data-reason', reason);
      expect(document.querySelectorAll('[aria-live="polite"]')[0]).not.toHaveTextContent(text);
    });

    it('does not offer Retry for a note', () => {
      const note = { id: 'n1', role: 'note', text: DROP_NOTE_TEXT.rate_limit } as Turn;
      render(<Thread turns={[TURN, note]} agents={[]} onResend={jest.fn()} />);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });
  });

  it('does not render the empty node while loading', () => {
    render(<Thread turns={[]} agents={[]} status="loading" empty={EMPTY} />);
    expect(screen.queryByText('Say hi')).not.toBeInTheDocument();
  });
});

describe('Thread room.no_target note', () => {
  it('shows a muted system row and announces it in the live region', () => {
    const note = { id: 'n1', role: 'note', text: 'x', roomEvent: 'room.no_target' } as Turn;
    render(<Thread turns={[note]} agents={[]} />);
    const line = screen.getByRole('listitem');
    expect(line).toHaveClass('turn-note');
    expect(line).not.toHaveAttribute('aria-live');
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(/No one was woken/);
  });
});
