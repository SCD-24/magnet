import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { HiddenGroup } from './RailHiddenGroup';

const SECOND = { id: '2', handle: 'second-bot', status: 'active' } as Agent;

function ui(hiddenAgents: Agent[] = [SECOND], selectedId?: string) {
  return (
    <HiddenGroup
      hiddenAgents={hiddenAgents}
      selectedId={selectedId}
      restoreFocus={jest.fn()}
      renderRow={(a) => <button data-agent-id={a.id}>{a.handle}</button>}
    />
  );
}

function setup(hiddenAgents: Agent[] = [SECOND], selectedId?: string) {
  return render(ui(hiddenAgents, selectedId));
}

describe('HiddenGroup', () => {
  it('renders nothing without hidden agents', () => {
    const { container } = setup([]);
    expect(container).toBeEmptyDOMElement();
  });

  it('names the toggle Hidden (N) and ties the chevron to aria-expanded', () => {
    setup();
    const toggle = screen.getByRole('button', { name: 'Hidden (1)' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.querySelector('.rail-hidden-chevron')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('starts expanded when the selected agent is hidden', () => {
    setup([SECOND], '2');
    expect(screen.getByRole('button', { name: 'Hidden (1)' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('stays collapsed when the selected agent is not hidden', () => {
    setup([SECOND], '1');
    expect(screen.getByRole('button', { name: 'Hidden (1)' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('opens when the selection changes to a hidden agent', () => {
    const { rerender } = setup([SECOND], '1');
    rerender(ui([SECOND], '2'));
    expect(screen.getByRole('button', { name: 'Hidden (1)' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });
});
