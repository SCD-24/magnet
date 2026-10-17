import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { NewAgentRole } from '../api';
import { arrowTarget, RoleCards } from './RoleCards';

function Harness({ initial = null }: { initial?: NewAgentRole | null }) {
  const [role, setRole] = useState<NewAgentRole | null>(initial);
  return (
    <>
      <p id="l">Role</p>
      <RoleCards labelledBy="l" value={role} onChange={setRole} />
    </>
  );
}

describe('arrowTarget', () => {
  it('wraps at both ends and ignores other keys', () => {
    expect(arrowTarget('ArrowRight', 5, 6)).toBe(0);
    expect(arrowTarget('ArrowDown', 1, 6)).toBe(2);
    expect(arrowTarget('ArrowLeft', 0, 6)).toBe(5);
    expect(arrowTarget('ArrowUp', 3, 6)).toBe(2);
    expect(arrowTarget('Enter', 3, 6)).toBeNull();
  });
});

describe('RoleCards', () => {
  it('is a radio group of six cards, each with a logo and a description', () => {
    render(<Harness />);
    const group = screen.getByRole('radiogroup', { name: 'Role' });
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toHaveLength(6);
    expect(group.querySelectorAll('img.role-card-logo')).toHaveLength(6);
    expect(screen.getByRole('radio', { name: /Coordinator/ })).toHaveTextContent(/routes work/);
    radios.forEach((r) => expect(r).toHaveAttribute('aria-checked', 'false'));
  });

  it('has one tab stop: the first card, then the selected one', () => {
    render(<Harness />);
    const stops = (): number[] =>
      screen.getAllByRole('radio').flatMap((r, i) => (r.tabIndex === 0 ? [i] : []));
    expect(stops()).toEqual([0]);
    fireEvent.click(screen.getByRole('radio', { name: /QA/ }));
    expect(stops()).toEqual([3]);
  });

  it('moves focus and selection with the arrow keys', () => {
    render(<Harness initial="dev" />);
    const dev = screen.getByRole('radio', { name: /Dev/ });
    dev.focus();
    fireEvent.keyDown(dev, { key: 'ArrowRight' });
    const design = screen.getByRole('radio', { name: /Design/ });
    expect(design).toHaveFocus();
    expect(design).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(design, { key: 'ArrowLeft' });
    expect(dev).toHaveFocus();
    fireEvent.keyDown(dev, { key: 'ArrowLeft' });
    expect(screen.getByRole('radio', { name: /Coordinator/ })).toHaveFocus();
  });
});
