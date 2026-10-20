import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { HiddenGroup } from './RailHiddenGroup';

const SECOND = { id: '2', handle: 'second-bot', status: 'active' } as Agent;

function setup(hiddenAgents: Agent[] = [SECOND]) {
  return render(
    <HiddenGroup
      hiddenAgents={hiddenAgents}
      restoreFocus={jest.fn()}
      renderRow={(a) => <button data-agent-id={a.id}>{a.handle}</button>}
    />,
  );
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
});
