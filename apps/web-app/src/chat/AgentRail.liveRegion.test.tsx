import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentRail } from './AgentRail';
import type { AgentMarkState } from './AgentMark';

const BOLT = { id: '1', handle: 'bolt', status: 'active' } as Agent;
const SECOND = { id: '2', handle: 'second-bot', status: 'active' } as Agent;

function setup() {
  const handlers = { onSelect: jest.fn(), onUnhide: jest.fn(), onArchive: jest.fn() };
  render(<AgentRail agents={[BOLT]} hiddenAgents={[SECOND]} selectedId="1" {...handlers} />);
  fireEvent.click(screen.getByRole('button', { name: 'Hidden (1)' }));
  return handlers;
}

describe('AgentRail live region', () => {
  it('has a single status region, empty at first', () => {
    setup();
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('announces Show in sidebar', () => {
    const h = setup();
    fireEvent.click(screen.getByRole('button', { name: /Show in sidebar/ }));
    expect(h.onUnhide).toHaveBeenCalledWith('2');
    expect(screen.getByRole('status')).toHaveTextContent('@second-bot is back in the sidebar.');
  });

  it('announces Archive', () => {
    const h = setup();
    fireEvent.click(screen.getByRole('button', { name: /^Archive/ }));
    expect(h.onArchive).toHaveBeenCalledWith('2');
    expect(screen.getByRole('status')).toHaveTextContent('@second-bot archived.');
  });

  describe('agent activity', () => {
    const rail = (activity: Record<string, AgentMarkState>, selectedId = '1') => (
      <AgentRail
        agents={[BOLT, SECOND]}
        selectedId={selectedId}
        activity={activity}
        onSelect={jest.fn()}
      />
    );

    it('announces another agent that starts waiting for you or fails', () => {
      const { rerender } = render(rail({}));
      rerender(rail({ '2': 'working' }));
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
      rerender(rail({ '2': 'waiting' }));
      expect(screen.getByRole('status')).toHaveTextContent('@second-bot is waiting for you.');
      rerender(rail({ '2': 'blocked' }));
      expect(screen.getByRole('status')).toHaveTextContent('@second-bot failed.');
    });

    it('says nothing for done, thinking, the open agent or a state present at mount', () => {
      const { rerender } = render(rail({ '2': 'waiting' }));
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
      rerender(rail({ '2': 'done' }));
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
      rerender(rail({ '1': 'waiting' }));
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });
  });
});
