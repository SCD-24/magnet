import { fireEvent, render, screen } from '@testing-library/react';
import type { PendingView } from './chatState';
import { Thread } from './Thread';

const AGENT = { id: 'a1', handle: 'atlas' };
const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const FACTS = {
  startedAt: new Date(T0).toISOString(),
  lastAt: new Date(T0 + 100_000).toISOString(),
  tools: [
    {
      requestId: 'r1',
      label: 'Command',
      state: 'running' as const,
      startedAt: new Date(T0 + 10_000).toISOString(),
    },
  ],
};

function renderPending(pending: Partial<PendingView> & Pick<PendingView, 'phase'>) {
  return render(
    <Thread
      turns={[{ id: 'u1', role: 'user', text: 'hi' }]}
      agents={[]}
      streaming={AGENT}
      pending={{ retryCount: 0, ...pending }}
      onCancel={jest.fn()}
    />,
  );
}

describe('Ask for status', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['thinking', 'still'] as const)('is offered in the %s phase', (phase) => {
    renderPending({ phase, facts: FACTS });
    expect(screen.getByRole('button', { name: 'Ask for status' })).toBeInTheDocument();
  });

  it.each(['queued', 'waiting', 'paused', 'stalled'] as const)('is not offered in %s', (phase) => {
    renderPending({ phase, facts: FACTS, pausedSince: '2026-01-01T10:00:00.000Z' });
    expect(screen.queryByRole('button', { name: 'Ask for status' })).not.toBeInTheDocument();
  });

  it('is not offered while stopping, or without any facts', () => {
    const { unmount } = renderPending({ phase: 'thinking', facts: FACTS, stop: 'stopping' });
    expect(screen.queryByRole('button', { name: 'Ask for status' })).not.toBeInTheDocument();
    unmount();
    renderPending({ phase: 'thinking' });
    expect(screen.queryByRole('button', { name: 'Ask for status' })).not.toBeInTheDocument();
  });

  it('shows a snapshot card that is a status region, not an agent reply', () => {
    jest.spyOn(Date, 'now').mockReturnValue(T0 + 110_000);
    renderPending({ phase: 'thinking', facts: FACTS });
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    const card = screen.getByText(/^Status snapshot · as of/).closest('[role="status"]');
    expect(card).toHaveTextContent('Not a reply from @atlas.');
    expect(card).toHaveTextContent(
      'Running for 1 min 50 s. Now: Command, for 1 min 40 s. Last activity 10 s ago.',
    );
    expect(screen.getByRole('button', { name: 'Refresh' }).closest('[role="status"]')).toBeNull();
  });

  it('keeps the running text five minutes after the last event while a tool runs', () => {
    jest.spyOn(Date, 'now').mockReturnValue(T0 + 400_000);
    renderPending({ phase: 'still', facts: FACTS });
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(screen.getByText(/Now: Command, for 6 min 30 s/)).toBeInTheDocument();
    expect(screen.queryByText(/No activity/)).not.toBeInTheDocument();
  });

  it('replaces the card on Refresh and removes it on Dismiss, returning focus to the button', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(T0 + 110_000);
    renderPending({ phase: 'thinking', facts: FACTS });
    const ask = screen.getByRole('button', { name: 'Ask for status' });
    fireEvent.click(ask);
    now.mockReturnValue(T0 + 135_000);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getAllByText(/^Status snapshot/)).toHaveLength(1);
    expect(screen.getByText(/Running for 2 min 15 s/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/^Status snapshot/)).not.toBeInTheDocument();
    expect(ask).toHaveFocus();
  });
});
