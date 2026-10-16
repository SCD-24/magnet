import { render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentRail } from './AgentRail';

const PINNED = { id: '1', handle: 'bolt', status: 'active', model_id: 'gpt-4o' } as Agent;
const UNPINNED = { id: '2', handle: 'atlas', status: 'active', model_id: null } as Agent;

function renderRail(agents: Agent[]) {
  const props = { selectedId: '1', onSelect: () => undefined };
  const view = render(<AgentRail agents={agents} {...props} />);
  return (next: Agent[]) => view.rerender(<AgentRail agents={next} {...props} />);
}

describe('AgentRail model badge', () => {
  it('shows the pinned model id, or Default model when unpinned', () => {
    renderRail([PINNED, UNPINNED]);
    expect(screen.getByRole('button', { name: '@bolt' })).toHaveAccessibleDescription('gpt-4o');
    expect(screen.getByRole('button', { name: '@atlas' })).toHaveAccessibleDescription(
      'Default model',
    );
  });

  it('keeps the handle as the accessible name and describes the item by the badge', () => {
    renderRail([PINNED]);
    const item = screen.getByRole('button', { name: '@bolt' });
    expect(item).toHaveAttribute('aria-describedby', 'rail-model-1');
    expect(document.getElementById('rail-model-1')).toHaveTextContent('gpt-4o');
  });

  it('updates the badge when the agent model changes', () => {
    const rerender = renderRail([UNPINNED]);
    expect(document.getElementById('rail-model-2')).toHaveTextContent('Default model');
    rerender([{ ...UNPINNED, model_id: 'claude-sonnet-4' } as Agent]);
    expect(document.getElementById('rail-model-2')).toHaveTextContent('claude-sonnet-4');
  });
});
