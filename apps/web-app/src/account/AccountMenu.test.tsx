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

  it('cycles with arrow keys over Settings, Review and Sign out', () => {
    render(
      <AccountMenu
        username="bo"
        onReview={jest.fn()}
        onSettings={jest.fn()}
        onSignOut={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu for bo$/ }));
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Review' })).toHaveFocus();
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

  it('lists Settings, Review, Sign out in order with a count badge in its name, and opens Review', () => {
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
    expect(names).toEqual([null, 'Review, 3 pending', null]);
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Settings',
      'Review3',
      'Sign out',
    ]);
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
});
