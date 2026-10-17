import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { EmptyChat } from './EmptyChat';
import { FIRST_AGENT_PROMPTS } from './examplePrompts';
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

  it('greets a new user and suggests starter prompts for the created Assistant', () => {
    const onPick = jest.fn();
    render(<EmptyChat agent={AGENT} onPick={onPick} greeting />);
    expect(screen.getByRole('heading')).toHaveTextContent(
      `Hi, I'm ${formatHandle(AGENT.handle)}, your assistant`,
    );
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(FIRST_AGENT_PROMPTS);
    fireEvent.click(screen.getByRole('button', { name: FIRST_AGENT_PROMPTS[0] }));
    expect(onPick).toHaveBeenCalledWith(FIRST_AGENT_PROMPTS[0]);
  });
});
