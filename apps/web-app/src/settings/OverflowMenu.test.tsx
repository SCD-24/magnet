import { fireEvent, render, screen } from '@testing-library/react';
import { OverflowMenu } from './OverflowMenu';

const ITEMS = [
  { key: 'a', label: 'Alpha' },
  { key: 'b', label: 'Beta' },
];

function setup() {
  const onChoose = jest.fn();
  render(
    <div>
      <OverflowMenu label="More for row" items={ITEMS} onChoose={onChoose} />
      <button type="button">outside</button>
    </div>,
  );
  const trigger = screen.getByRole('button', { name: 'More for row' });
  return { onChoose, trigger };
}

describe('OverflowMenu', () => {
  it('exposes the trigger name and expanded state', () => {
    const { trigger } = setup();
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
  });

  it('focuses the first item and moves with arrows, wrapping', () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    const [alpha, beta] = screen.getAllByRole('menuitem');
    expect(alpha).toHaveFocus();
    fireEvent.keyDown(alpha, { key: 'ArrowDown' });
    expect(beta).toHaveFocus();
    fireEvent.keyDown(beta, { key: 'ArrowDown' });
    expect(alpha).toHaveFocus();
    fireEvent.keyDown(alpha, { key: 'ArrowUp' });
    expect(beta).toHaveFocus();
  });

  it('closes on Escape and returns focus to the trigger', () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on an outside click', () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'outside' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('chooses an item, closes and returns focus', () => {
    const { trigger, onChoose } = setup();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Beta' }));
    expect(onChoose).toHaveBeenCalledWith('b');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
