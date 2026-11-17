import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { BUILTIN_AGENT_TEMPLATES } from '@magnet/api-contract/agent-templates';
import { startOptions } from './agentRoles';
import { arrowTarget, RoleCards } from './RoleCards';

const TEMPLATES = BUILTIN_AGENT_TEMPLATES.map((t) => ({ ...t, builtin: true, customized: false }));
const OPTIONS = startOptions(TEMPLATES);

interface HarnessProps {
  initial?: string | null;
  setupTitles?: Record<string, string>;
}

function Harness({ initial = null, setupTitles }: HarnessProps) {
  const [key, setKey] = useState<string | null>(initial);
  return (
    <>
      <p id="l">Start from</p>
      <RoleCards
        labelledBy="l"
        options={OPTIONS}
        value={key}
        onChange={setKey}
        setupTitles={setupTitles}
      />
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
  it('is a radio group of the given definitions plus Start from scratch, each with a logo', () => {
    render(<Harness />);
    const group = screen.getByRole('radiogroup', { name: 'Start from' });
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(TEMPLATES.length + 1);
    expect(group.querySelectorAll('img.role-card-logo')).toHaveLength(TEMPLATES.length + 1);
    expect(screen.getByRole('radio', { name: /Coordinator/ })).toHaveTextContent(/routes work/);
    expect(radios.at(-1)).toHaveTextContent('Start from scratch');
    radios.forEach((r) => expect(r).toHaveAttribute('aria-checked', 'false'));
  });

  it('has one tab stop: the first card, then the selected one', () => {
    render(<Harness />);
    const stops = (): number[] =>
      screen.getAllByRole('radio').flatMap((r, i) => (r.tabIndex === 0 ? [i] : []));
    expect(stops()).toEqual([0]);
    fireEvent.click(screen.getByRole('radio', { name: /QA/ }));
    expect(stops()).toEqual([4]);
  });

  it('keeps the first card as the tab stop while the picked key is not listed', () => {
    render(<Harness initial="custom-gone" />);
    expect(screen.getAllByRole('radio')[0].tabIndex).toBe(0);
  });

  it('names a listed setup other than General on its card', () => {
    render(<Harness setupTitles={{ general: 'General', developer: 'Developer setup' }} />);
    expect(screen.getByRole('radio', { name: /Developer/ })).toHaveTextContent(
      'Setup: Developer setup',
    );
    expect(screen.getByRole('radio', { name: /Coordinator/ })).not.toHaveTextContent('Setup:');
    expect(screen.getByRole('radio', { name: /QA/ })).not.toHaveTextContent('Setup:');
  });

  it('moves focus and selection with the arrow keys', () => {
    render(<Harness initial="dev" />);
    const dev = screen.getByRole('radio', { name: /Developer/ });
    dev.focus();
    fireEvent.keyDown(dev, { key: 'ArrowRight' });
    const design = screen.getByRole('radio', { name: /Designer/ });
    expect(design).toHaveFocus();
    expect(design).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(design, { key: 'ArrowLeft' });
    expect(dev).toHaveFocus();
    fireEvent.keyDown(dev, { key: 'ArrowLeft' });
    expect(screen.getByRole('radio', { name: /Coordinator/ })).toHaveFocus();
  });
});
