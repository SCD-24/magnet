import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent } from '../api';
import type { Turn } from './chatTypes';
import { FORK_HERE_LABEL, ForkActionProvider } from './forkAction';
import { forkedHeaderText } from './forkedHistory';
import { COMPACTED_REASON, COMPACTED_TAINTED_TEXT, COMPACTED_TEXT } from './sideTurns';
import { Thread } from './Thread';
import { ArchivedChatNotice, GoalChip } from './ThreadMetaBar';

const DEV: Agent = { id: 'A1', handle: 'dev', status: 'active' };

const TURNS: Turn[] = [
  { id: 'h', role: 'note', reason: 'forked', text: forkedHeaderText('Plan') },
  { id: 'i1', role: 'user', text: 'old question', inherited: true },
  { id: 'i2', role: 'agent', text: 'old answer', agentId: 'A1', inherited: true },
  { id: 'c', role: 'note', reason: COMPACTED_REASON, text: COMPACTED_TEXT },
  { id: 'u1', role: 'user', text: 'why?', side: true },
  { id: 'E9', role: 'agent', text: 'because', agentId: 'A1', side: true },
  { id: 'E10', role: 'agent', text: 'main answer', agentId: 'A1' },
];

function renderThread(forkAt?: (id: string) => void) {
  return render(
    <ForkActionProvider forkAt={forkAt}>
      <Thread turns={TURNS} agents={[DEV]} />
    </ForkActionProvider>,
  );
}

describe('thread extras', () => {
  it('shows the side answer as its own labelled card, apart from the replies', () => {
    renderThread();
    const card = screen.getByRole('region', { name: 'Side answer from @dev' });
    expect(card).toHaveTextContent('because');
    expect(within(card).queryByRole('button', { name: 'Copy reply' })).toBeNull();
    expect(screen.getByText('Side question')).toBeInTheDocument();
    expect(screen.getByText('why?').closest('li')).toHaveClass('turn-side');
  });

  it('mutes inherited messages under the fork header and marks the compaction', () => {
    renderThread();
    expect(screen.getByText('Forked from Plan')).toHaveAttribute('data-reason', 'forked');
    expect(screen.getByText('old question').closest('li')).toHaveClass('turn-inherited');
    expect(screen.getByText('old answer').closest('li')).toHaveClass('turn-inherited');
    expect(screen.getByText(COMPACTED_TEXT)).toHaveAttribute('data-reason', COMPACTED_REASON);
  });

  it('marks a compaction whose summary is based on web content', () => {
    const turns: Turn[] = [
      { id: 'w', role: 'note', reason: COMPACTED_REASON, text: COMPACTED_TAINTED_TEXT },
    ];
    render(<Thread turns={turns} agents={[DEV]} />);
    expect(screen.getByText(COMPACTED_TAINTED_TEXT)).toHaveAttribute(
      'data-reason',
      COMPACTED_REASON,
    );
  });

  it("offers 'Fork from here' on the chat's own replies only, saying what it keeps", () => {
    const forkAt = jest.fn();
    renderThread(forkAt);
    const buttons = screen.getAllByRole('button', { name: new RegExp(`^${FORK_HERE_LABEL}`) });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName(/up to and including this reply/);
    fireEvent.click(buttons[0]);
    expect(forkAt).toHaveBeenCalledWith('E10');
  });

  it('offers no fork item where the chat has no /fork', () => {
    renderThread();
    expect(screen.queryByRole('button', { name: new RegExp(`^${FORK_HERE_LABEL}`) })).toBeNull();
  });
});

describe('GoalChip', () => {
  it('pins the goal, and nothing without one', () => {
    const { rerender } = render(<GoalChip goal="Ship it" />);
    expect(screen.getByText('Goal')).toBeInTheDocument();
    expect(screen.getByText('Ship it')).toBeInTheDocument();
    rerender(<GoalChip goal={null} />);
    expect(screen.queryByText('Goal')).toBeNull();
  });
});

describe('ArchivedChatNotice', () => {
  it('says the chat is archived and starts a new one', () => {
    const onNewChat = jest.fn();
    render(<ArchivedChatNotice archived onNewChat={onNewChat} />);
    expect(screen.getByRole('status')).toHaveTextContent('This chat is archived');
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(onNewChat).toHaveBeenCalled();
  });

  it('shows nothing for a chat that is not archived', () => {
    render(<ArchivedChatNotice archived={false} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
