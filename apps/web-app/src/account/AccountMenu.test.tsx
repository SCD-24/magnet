import { fireEvent, render, screen } from '@testing-library/react';
import { AccountMenu } from './AccountMenu';

function setup() {
  const onSettings = jest.fn();
  const onSignOut = jest.fn();
  render(<AccountMenu username="sam" onSettings={onSettings} onSignOut={onSignOut} />);
  const button = screen.getByRole('button', { name: /Account menu for sam$/ });
  return { button, onSettings, onSignOut };
}

describe('AccountMenu', () => {
  it('includes its visible initials in the accessible name (WCAG 2.5.3)', () => {
    const { button } = setup();
    expect(button).toHaveTextContent('SA');
    expect(button).toHaveAccessibleName('SA sam: Account menu for sam');
  });

  it('shows the avatar initials, the username and a decorative chevron in the row', () => {
    const { button } = setup();
    expect(button.querySelector('.account-avatar')).toHaveTextContent('SA');
    expect(button.querySelector('.account-avatar')).toHaveAttribute('aria-hidden', 'true');
    expect(button.querySelector('.account-username')).toHaveTextContent('sam');
    expect(button.querySelector('.account-chevron')).toHaveAttribute('aria-hidden', 'true');
  });

  it('opens and focuses the first item', () => {
    const { button } = setup();
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toHaveFocus();
  });

  it('cycles with arrow keys', () => {
    const { button } = setup();
    fireEvent.click(button);
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Sign out' })).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(screen.getByRole('menuitem', { name: 'Sign out' })).toHaveFocus();
  });

  it('closes on Escape and returns focus to the button', () => {
    const { button } = setup();
    fireEvent.click(button);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('closes on outside pointerdown', () => {
    const { button } = setup();
    fireEvent.click(button);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('closes then calls the chosen callback', () => {
    const { button, onSettings, onSignOut } = setup();
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(onSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it('lists System above Settings and calls onSystem when given', () => {
    const onSystem = jest.fn();
    render(
      <AccountMenu
        username="sam"
        onSystem={onSystem}
        onSettings={jest.fn()}
        onSignOut={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    const names = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(names).toEqual(['System', 'Settings', 'Sign out']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'System' }));
    expect(onSystem).toHaveBeenCalledTimes(1);
  });

  it('lists System, Agents, Skills, Tools, Connections, Settings, Sign out in order and calls their handlers', () => {
    const onTools = jest.fn();
    const onConnections = jest.fn();
    const onAgents = jest.fn();
    const onSkills = jest.fn();
    render(
      <AccountMenu
        username="sam"
        onSystem={jest.fn()}
        onAgents={onAgents}
        onSkills={onSkills}
        onTools={onTools}
        onConnections={onConnections}
        onSettings={jest.fn()}
        onSignOut={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    const names = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(names).toEqual([
      'System',
      'Agents',
      'Skills',
      'Tools',
      'Connections',
      'Settings',
      'Sign out',
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Agents' }));
    expect(onAgents).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Skills' }));
    expect(onSkills).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tools' }));
    expect(onTools).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connections' }));
    expect(onConnections).toHaveBeenCalledTimes(1);
  });

  it('omits Agents, Skills and Tools when no handler is given', () => {
    const { button } = setup();
    fireEvent.click(button);
    expect(screen.queryByRole('menuitem', { name: 'Agents' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Skills' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Tools' })).toBeNull();
  });

  it('lists Lessons after Skills and calls onBrain; omits it when no handler is given', () => {
    const onBrain = jest.fn();
    const { unmount } = render(
      <AccountMenu
        username="sam"
        onSkills={jest.fn()}
        onBrain={onBrain}
        onTools={jest.fn()}
        onSettings={jest.fn()}
        onSignOut={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    const names = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(names).toEqual(['Skills', 'Lessons', 'Tools', 'Settings', 'Sign out']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Lessons' }));
    expect(onBrain).toHaveBeenCalledTimes(1);
    unmount();
    const { button } = setup();
    fireEvent.click(button);
    expect(screen.queryByRole('menuitem', { name: 'Lessons' })).toBeNull();
  });

  it('lists Review before Settings with a count badge in its name, and opens Review', () => {
    const onReview = jest.fn();
    render(
      <AccountMenu
        username="sam"
        onReview={onReview}
        reviewCount={3}
        onSettings={jest.fn()}
        onSignOut={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    const names = screen.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'));
    expect(names[0]).toBe('Review, 3 pending');
    const review = screen.getByRole('menuitem', { name: 'Review, 3 pending' });
    expect(review.querySelector('.account-badge')).toHaveTextContent('3');
    fireEvent.click(review);
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('hides the Review badge at 0, and the item without a handler', () => {
    const { unmount } = render(
      <AccountMenu
        username="sam"
        onReview={jest.fn()}
        reviewCount={0}
        onSettings={jest.fn()}
        onSignOut={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    const review = screen.getByRole('menuitem', { name: 'Review' });
    expect(review.querySelector('.account-badge')).toBeNull();
    unmount();
    fireEvent.click(setup().button);
    expect(screen.queryByRole('menuitem', { name: /^Review/ })).toBeNull();
  });

  it('lists Computer after System and calls onComputer; omits it without a handler', () => {
    const onComputer = jest.fn();
    const { unmount } = render(
      <AccountMenu
        username="sam"
        onSystem={jest.fn()}
        onComputer={onComputer}
        onSettings={jest.fn()}
        onSignOut={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    const names = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(names).toEqual(['System', 'Computer', 'Settings', 'Sign out']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Computer' }));
    expect(onComputer).toHaveBeenCalledTimes(1);
    unmount();
    fireEvent.click(setup().button);
    expect(screen.queryByRole('menuitem', { name: 'Computer' })).toBeNull();
  });

  it('omits System when no handler is given', () => {
    const { button } = setup();
    fireEvent.click(button);
    expect(screen.queryByRole('menuitem', { name: 'System' })).toBeNull();
  });
});
