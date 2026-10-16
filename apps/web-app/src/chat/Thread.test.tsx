import { fireEvent, render, screen } from '@testing-library/react';
import type { Turn } from './chatState';
import { Thread } from './Thread';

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

  it('does not render the empty node while loading', () => {
    render(<Thread turns={[]} agents={[]} status="loading" empty={EMPTY} />);
    expect(screen.queryByText('Say hi')).not.toBeInTheDocument();
  });
});
