import { act, fireEvent, render, screen, within } from '@testing-library/react';
import {
  chatReducer,
  DROP_NOTE_TEXT,
  initialChatState,
  type ChatState,
  type Turn,
} from './chatState';
import { Thread } from './Thread';
import type { Agent, ThreadItem } from '../api';

const TURN = { id: 't1', role: 'user', text: 'hello there' } as Turn;
const ERROR = { id: 'e1', role: 'error', text: 'Error: boom' } as Turn;
const EMPTY = <p>Say hi</p>;

describe('Thread', () => {
  it('renders the list of turns by default and hides the empty node', () => {
    render(<Thread turns={[TURN]} agents={[]} empty={EMPTY} />);
    expect(screen.getByRole('list', { name: 'Conversation' })).toBeInTheDocument();
    expect(screen.getByText('hello there')).toBeInTheDocument();
    expect(screen.queryByText('Say hi')).not.toBeInTheDocument();
  });

  it('shows a loading status and no list or empty node while loading', () => {
    render(<Thread turns={[]} agents={[]} status="loading" empty={EMPTY} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading messages…');
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByText('Say hi')).not.toBeInTheDocument();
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

  describe('message bubbles', () => {
    const AGENTS = [{ id: 'A1', handle: 'atlas', status: 'active' }];
    const AT = '2026-01-02T03:04:05.000Z';
    const user = (id: string, text: string) => ({ id, role: 'user', text }) as Turn;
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
    const file = (name: string, mediaType: string) => ({
      path: `uploads/T/${name}`,
      version: 1,
      sha256: name[0].repeat(64),
      name,
      mediaType,
      size: 5,
    });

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
      expect(item?.querySelector('svg.agent-avatar')).not.toBeNull();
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
      const { container } = render(
        <Thread turns={[TURN, ERROR, agentMessage('m1')]} agents={AGENTS} streaming={AGENTS[0]} />,
      );
      expect(container.querySelector('.reply-actions')).toBeNull();
    });

    it('shows a typing bubble only for the streaming agent, labelled for assistive tech', () => {
      const turns = [TURN];
      const { container, rerender } = render(
        <Thread turns={turns} agents={AGENTS} streaming={AGENTS[0]} />,
      );
      const dots = container.querySelector('.turn-streaming .turn-dots');
      expect(dots).toHaveAttribute('role', 'img');
      expect(dots).toHaveAttribute('aria-label', expect.stringMatching(/is thinking/));
      expect(dots?.querySelectorAll('.turn-dot')).toHaveLength(3);
      rerender(<Thread turns={turns} agents={AGENTS} />);
      expect(container.querySelector('.turn-streaming')).toBeNull();
    });

    it('shows Retry on an error bubble that resends the previous user text', () => {
      const onResend = jest.fn();
      const turns = [user('u2', 'second'), { ...user('u3', 'q'), side: true }, ERROR];
      render(<Thread turns={turns} agents={AGENTS} onResend={onResend} />);
      expect(screen.getByRole('alert')).toHaveTextContent('Error: boom');
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onResend).toHaveBeenCalledTimes(1);
      expect(onResend).toHaveBeenCalledWith('second');
    });

    it('resends the attachments of the previous user turn and shows an attachment-only turn', () => {
      const onResend = jest.fn();
      const attachments = [file('a.png', 'image/png'), file('b.pdf', 'application/pdf')];
      const turns = [{ ...user('u1', ''), attachments }, ERROR];
      const { container } = render(<Thread turns={turns} agents={AGENTS} onResend={onResend} />);
      expect(container.querySelectorAll('.turn-user')).toHaveLength(1);
      expect(container.querySelector('.turn-user .turn-bubble')).toBeNull();
      expect(screen.getByRole('list', { name: 'Attachments' })).toHaveTextContent('b.pdf');
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onResend).toHaveBeenCalledWith('', attachments);
    });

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
      render(<Thread turns={[TURN, ERROR]} agents={[]} onResend={jest.fn()} resendDisabled />);
      expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
    });

    it('hides Retry without onResend or without a previous user turn', () => {
      const { rerender } = render(<Thread turns={[TURN, ERROR]} agents={[]} />);
      const retry = () => screen.queryByRole('button', { name: 'Retry' });
      expect(retry()).not.toBeInTheDocument();
      rerender(<Thread turns={[ERROR]} agents={[]} onResend={jest.fn()} />);
      expect(retry()).not.toBeInTheDocument();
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

    it('keeps a pause note between its turns and announces it once, not on the row', () => {
      const note = { id: 'n1', role: 'note', text: DROP_NOTE_TEXT.hop_limit, reason: 'hop_limit' };
      const after = { id: 't2', role: 'user', text: 'later' } as Turn;
      const { rerender } = render(<Thread turns={[TURN, note as Turn]} agents={[]} />);
      expect(screen.getByText(DROP_NOTE_TEXT.hop_limit, { selector: 'li' })).not.toHaveAttribute(
        'aria-live',
      );
      const regions = document.querySelectorAll('[aria-live="polite"]');
      expect(regions).toHaveLength(1);
      expect(regions[0]).toHaveTextContent(DROP_NOTE_TEXT.hop_limit);
      rerender(<Thread turns={[TURN, note as Turn, after]} agents={[]} />);
      const items = screen.getAllByRole('listitem').map((li) => li.textContent);
      expect(items.findIndex((t) => t?.includes('Paused after'))).toBe(1);
      expect(items).toHaveLength(3);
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

    it('shows a room.no_target note as a muted row announced in the live region', () => {
      const note = { id: 'n1', role: 'note', text: 'x', roomEvent: 'room.no_target' } as Turn;
      render(<Thread turns={[note]} agents={[]} />);
      const line = screen.getByRole('listitem');
      expect(line).toHaveClass('turn-note');
      expect(line).not.toHaveAttribute('aria-live');
      expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(/No one was woken/);
    });

    it('does not offer Retry for a note', () => {
      const note = { id: 'n1', role: 'note', text: DROP_NOTE_TEXT.rate_limit } as Turn;
      render(<Thread turns={[TURN, note]} agents={[]} onResend={jest.fn()} />);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });
  });

  describe('task feedback', () => {
    const TH = 'th-1';
    const event = (id: string, type: string, extra: Record<string, unknown> = {}): ThreadItem => ({
      id,
      type,
      payload: { taskId: 't1', threadId: TH, agentId: 'a1', ...extra },
    });
    const reply = event('R1', 'agent.reply', { text: 'done' });
    const completed = event('C1', 'task.completed');
    const run = (...events: ThreadItem[]): ChatState =>
      events.reduce(
        (state, item) => chatReducer(state, { type: 'event', event: item, threadId: TH }),
        initialChatState,
      );
    const agentTurn = (state: ChatState) => state.turns.find((turn) => turn.role === 'agent');
    const agentTurns = (state: ChatState): Turn[] => state.turns.filter((t) => t.role === 'agent');
    const thumb = { name: 'Good answer' };

    it('marks the reply with its task and finishes it on task.completed in either order, replaying to the same state', () => {
      for (const state of [run(reply, completed), run(completed, reply)]) {
        expect(agentTurn(state)).toMatchObject({ taskId: 't1', finished: true });
      }
      const once = run(reply, completed);
      const twice = run(reply, completed, reply, completed);
      expect(twice.turns).toEqual(once.turns);
      expect(twice.extras).toEqual(once.extras);
    });

    it('leaves a failed task unfinished', () => {
      const state = run(reply, event('X1', 'task.failed', { code: 'agent_error' }));
      expect(agentTurn(state)).toMatchObject({ taskId: 't1' });
      expect(agentTurn(state)?.finished).toBeUndefined();
      expect(state.turns.find((turn) => turn.role === 'failure')?.finished).toBeUndefined();
    });

    it('shows the thumbs only for a finished task and only with onVote', () => {
      const { rerender } = render(
        <Thread turns={agentTurns(run(reply))} agents={[]} onVote={jest.fn()} />,
      );
      expect(screen.queryByRole('button', thumb)).not.toBeInTheDocument();
      const finished = agentTurns(run(reply, completed));
      rerender(<Thread turns={finished} agents={[]} />);
      expect(screen.queryByRole('button', thumb)).not.toBeInTheDocument();
      rerender(<Thread turns={finished} agents={[]} onVote={jest.fn()} />);
      expect(screen.getByRole('button', thumb)).toBeInTheDocument();
    });

    it('shows no thumbs under an earlier reply of the same task', () => {
      const first = { ...agentTurn(run(reply, completed)) } as Turn;
      const second = { ...first, id: 'R2' };
      render(<Thread turns={[first, second]} agents={[]} onVote={jest.fn()} />);
      expect(screen.getAllByRole('button', thumb)).toHaveLength(1);
    });

    it('votes once with the task and shows the stored verdict', async () => {
      const onVote = jest.fn().mockResolvedValue('down');
      render(<Thread turns={agentTurns(run(reply, completed))} agents={[]} onVote={onVote} />);
      fireEvent.click(screen.getByRole('button', thumb));
      expect(
        await screen.findByRole('button', { name: 'Bad answer', pressed: true }),
      ).toBeDisabled();
      expect(onVote).toHaveBeenCalledTimes(1);
      expect(onVote).toHaveBeenCalledWith('t1', 'up');
    });

    it('shows a verdict from task.feedback pressed on load', () => {
      const state = run(reply, completed, event('F1', 'task.feedback', { verdict: 'up' }));
      render(<Thread turns={agentTurns(state)} agents={[]} onVote={jest.fn()} />);
      expect(screen.getByRole('button', { name: 'Good answer', pressed: true })).toBeDisabled();
    });
  });
});
