import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentRail } from './AgentRail';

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
});
