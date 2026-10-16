import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { EmptyChat } from './EmptyChat';
import { formatHandle } from './handle';

const AGENT = { id: '1', handle: 'bolt', status: 'active' } as Agent;

describe('EmptyChat', () => {
  it('says the agent is ready', () => {
    render(<EmptyChat agent={AGENT} onPick={() => undefined} />);
    expect(screen.getByText(`${formatHandle(AGENT.handle)} is ready`)).toBeInTheDocument();
  });

  it('shows 2-3 prompt buttons', () => {
    render(<EmptyChat agent={AGENT} onPick={() => undefined} />);
    const count = screen.getAllByRole('button').length;
    expect(count).toBeGreaterThanOrEqual(2);
    expect(count).toBeLessThanOrEqual(3);
  });

  it('calls onPick with the clicked prompt text', () => {
    const onPick = jest.fn();
    render(<EmptyChat agent={AGENT} onPick={onPick} />);
    const [first] = screen.getAllByRole('button');
    fireEvent.click(first as HTMLElement);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(first?.textContent);
  });
});
