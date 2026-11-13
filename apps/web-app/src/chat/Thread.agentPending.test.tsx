import { fireEvent, render, screen } from '@testing-library/react';
import type { Turn } from './chatState';
import type { AgentPlaceholder } from './RoomPlaceholders';
import { Thread, type ThreadProps } from './Thread';

const ATLAS = { id: 'a1', handle: 'atlas' };
const BEA = { id: 'a2', handle: 'bea' };
const USER = { id: 'u1', role: 'user', text: 'both of you, go' } as Turn;

function placeholder(
  taskId: string,
  agent: AgentPlaceholder['agent'],
  phase: AgentPlaceholder['phase'] = 'thinking',
): AgentPlaceholder {
  return { taskId, agent, phase };
}

function renderRoom(props: Partial<ThreadProps> = {}) {
  const onCancelTask = jest.fn();
  const view = render(
    <Thread
      turns={[USER]}
      agents={[ATLAS, BEA] as ThreadProps['agents']}
      onCancelTask={onCancelTask}
      {...props}
    />,
  );
  return { ...view, onCancelTask };
}

describe('Thread room placeholders', () => {
  it('shows a thinking placeholder for every woken agent at once, in order', () => {
    renderRoom({ agentPending: [placeholder('T1', ATLAS), placeholder('T2', BEA)] });
    const dots = screen.getAllByRole('img').map((el) => el.getAttribute('aria-label'));
    expect(dots).toEqual(['@atlas is thinking…', '@bea is thinking…']);
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      '@atlas, @bea are thinking…',
    );
  });

  it('gives each working agent its own Stop button', () => {
    renderRoom({ agentPending: [placeholder('T1', ATLAS), placeholder('T2', BEA, 'still')] });
    expect(screen.getByRole('button', { name: 'Stop @atlas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop @bea' })).toBeInTheDocument();
  });

  it('shows Still working for one agent only, and cancels just that task', () => {
    const { onCancelTask } = renderRoom({
      agentPending: [placeholder('T1', ATLAS, 'still'), placeholder('T2', BEA)],
    });
    expect(screen.getAllByText('Still working…')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Stop @atlas' }));
    expect(onCancelTask).toHaveBeenCalledTimes(1);
    expect(onCancelTask).toHaveBeenCalledWith('T1');
    expect(screen.getByRole('img', { name: '@bea is thinking…' })).toBeInTheDocument();
  });

  it('stalls one agent alone: its card, and the sibling keeps its placeholder', () => {
    const { onCancelTask } = renderRoom({
      agentPending: [placeholder('T1', ATLAS, 'stalled'), placeholder('T2', BEA)],
    });
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('img', { name: '@bea is thinking…' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    expect(onCancelTask).toHaveBeenCalledWith('T1');
  });

  it('shows the approval wait for the agent that needs one', () => {
    renderRoom({ agentPending: [placeholder('T1', ATLAS, 'waiting'), placeholder('T2', BEA)] });
    expect(screen.getAllByText('Waiting for your approval.').length).toBeGreaterThan(0);
    expect(screen.getByRole('img', { name: '@bea is thinking…' })).toBeInTheDocument();
  });

  it('announces a reply as it posts, next to the agent still working', () => {
    const reply = { id: 'r1', role: 'agent', text: 'done', agentId: 'a2' } as Turn;
    renderRoom({ turns: [USER, reply], agentPending: [placeholder('T1', ATLAS)] });
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      '@bea replied. @atlas is thinking…',
    );
  });

  it('renders no placeholder once nobody is pending', () => {
    renderRoom({ agentPending: [] });
    expect(screen.queryByRole('img')).toBeNull();
  });
});
