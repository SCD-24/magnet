import { act, fireEvent, render, screen } from '@testing-library/react';
import { ReplyActions } from './ReplyActions';

const up = () => screen.getByRole('button', { name: 'Good answer' });
const down = () => screen.getByRole('button', { name: 'Bad answer' });

describe('ReplyActions feedback', () => {
  it('shows no thumbs without a task id or before the task finished', () => {
    const { rerender } = render(<ReplyActions text="a" finished />);
    expect(screen.queryByRole('button', { name: 'Good answer' })).toBeNull();
    rerender(<ReplyActions text="a" taskId="t1" />);
    expect(screen.queryByRole('button', { name: 'Bad answer' })).toBeNull();
    rerender(<ReplyActions text="a" taskId="t1" finished={false} />);
    expect(screen.queryByRole('button', { name: 'Good answer' })).toBeNull();
  });

  it('shows two unpressed buttons for a finished task', () => {
    render(<ReplyActions text="a" taskId="t1" finished onVote={jest.fn()} />);
    expect(up()).toHaveAttribute('aria-pressed', 'false');
    expect(down()).toHaveAttribute('aria-pressed', 'false');
    expect(up()).toBeEnabled();
  });

  it('votes once, disables both buttons and presses the chosen one', async () => {
    const onVote = jest.fn().mockResolvedValue('up');
    render(<ReplyActions text="a" taskId="t1" finished onVote={onVote} />);
    await act(async () => {
      fireEvent.click(up());
    });
    expect(onVote).toHaveBeenCalledTimes(1);
    expect(onVote).toHaveBeenCalledWith('up');
    expect(up()).toHaveAttribute('aria-pressed', 'true');
    expect(up()).toBeDisabled();
    expect(down()).toHaveAttribute('aria-pressed', 'false');
    expect(down()).toBeDisabled();
  });

  it('shows the stored verdict when it differs from the one cast', async () => {
    const onVote = jest.fn().mockResolvedValue('down');
    render(<ReplyActions text="a" taskId="t1" finished onVote={onVote} />);
    await act(async () => {
      fireEvent.click(up());
    });
    expect(down()).toHaveAttribute('aria-pressed', 'true');
    expect(up()).toHaveAttribute('aria-pressed', 'false');
  });

  it('disables both buttons while the vote is pending', async () => {
    let resolve: (v: 'up' | 'down') => void = () => undefined;
    const onVote = jest.fn(() => new Promise<'up' | 'down'>((r) => (resolve = r)));
    render(<ReplyActions text="a" taskId="t1" finished onVote={onVote} />);
    fireEvent.click(down());
    expect(up()).toBeDisabled();
    expect(down()).toBeDisabled();
    await act(async () => resolve('down'));
    expect(down()).toHaveAttribute('aria-pressed', 'true');
  });

  it('starts pressed and disabled when the verdict prop is set', () => {
    render(<ReplyActions text="a" taskId="t1" finished verdict="down" onVote={jest.fn()} />);
    expect(down()).toHaveAttribute('aria-pressed', 'true');
    expect(down()).toBeDisabled();
    expect(up()).toBeDisabled();
  });

  it('shows small inline text on failure and lets the user retry', async () => {
    const onVote = jest.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue('up');
    render(<ReplyActions text="a" taskId="t1" finished onVote={onVote} />);
    await act(async () => {
      fireEvent.click(up());
    });
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save your feedback");
    expect(up()).toBeEnabled();
    expect(up()).toHaveAttribute('aria-pressed', 'false');
    await act(async () => {
      fireEvent.click(up());
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(up()).toHaveAttribute('aria-pressed', 'true');
  });

  it('uses focusable native buttons so Enter and Space operate them', () => {
    render(<ReplyActions text="a" taskId="t1" finished onVote={jest.fn()} />);
    for (const button of [up(), down()]) {
      expect(button.tagName).toBe('BUTTON');
      expect(button).toHaveAttribute('type', 'button');
      expect(button).not.toHaveAttribute('tabindex');
      button.focus();
      expect(button).toHaveFocus();
    }
  });
});
