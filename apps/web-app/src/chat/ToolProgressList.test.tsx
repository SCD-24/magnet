import type { ToolTarget } from '@magnet/runtime-contracts';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ToolProgressItem } from './chatTypes';
import { ToolProgressList } from './ToolProgressList';

const READ: ToolProgressItem = {
  requestId: 'R1',
  label: 'File read',
  state: 'running',
  target: { kind: 'path', value: 'notes/plan.md' },
};

describe('ToolProgressList', () => {
  it('lists each tool with the word for its state in a polite live region', () => {
    const { container } = render(
      <ToolProgressList
        tools={[
          { requestId: 'R1', label: 'Command', state: 'done' },
          { requestId: 'R2', label: 'Screenshot', state: 'failed' },
          { requestId: 'R3', label: 'File read', state: 'running' },
          { requestId: 'R4', label: 'File edit', state: 'waiting' },
          { requestId: 'R5', label: 'Command', state: 'denied' },
          { requestId: 'R6', label: 'Web page fetch', state: 'expired' },
          { requestId: 'R7', label: 'Command', state: 'stopped' },
          { requestId: 'R8', label: 'Computer action', state: 'paused' },
        ]}
      />,
    );
    const items = screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items).toEqual([
      'Command — done',
      'Screenshot — failed',
      'File read — running',
      'File edit — waiting for approval',
      'Command — denied',
      'Web page fetch — expired',
      'Command — stopped',
      'Computer action — paused, you have control',
    ]);
    expect(container.firstElementChild).toHaveAttribute('aria-live', 'polite');
  });

  it('keeps an empty live region when no tool has started', () => {
    const { container } = render(<ToolProgressList />);
    expect(screen.queryByRole('list')).toBeNull();
    expect(container.firstElementChild).toHaveAttribute('aria-live', 'polite');
  });

  it('opens and closes a line with a target from its native button', () => {
    render(<ToolProgressList tools={[READ]} />);
    const toggle = screen.getByRole('button', { name: 'File read — running' });
    // A native button gives Enter and Space for free; jsdom does not simulate them.
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle).toHaveAttribute('type', 'button');
    toggle.focus();
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('notes/plan.md')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const detail = screen.getByText('notes/plan.md');
    expect(detail).toBeVisible();
    expect(toggle.getAttribute('aria-controls')).toBe(detail.id);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(detail).not.toBeVisible();
    expect(detail).toBeEmptyDOMElement();
  });

  it('gives a line without a target no button', () => {
    render(<ToolProgressList tools={[{ requestId: 'R2', label: 'Command', state: 'done' }]} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('listitem').innerHTML).toBe(
      'Command — <span class="tool-progress-state">done</span>',
    );
  });

  it('stays open when its line changes state', () => {
    const { rerender } = render(<ToolProgressList tools={[READ]} />);
    fireEvent.click(screen.getByRole('button'));
    const other: ToolProgressItem = { requestId: 'R0', label: 'Command', state: 'running' };
    rerender(<ToolProgressList tools={[other, { ...READ, state: 'done' }]} />);
    const toggle = screen.getByRole('button', { name: 'File read — done' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('notes/plan.md')).toBeVisible();
  });

  it('keeps the opened detail out of the live region announcements', () => {
    const { container } = render(<ToolProgressList tools={[READ]} />);
    const region = container.firstElementChild;
    const toggle = screen.getByRole('button');
    const detail = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    // The opt-out is in place before the detail has any text.
    expect(detail).toHaveAttribute('aria-live', 'off');
    fireEvent.click(toggle);
    expect(screen.getByText('notes/plan.md')).toBe(detail);
    expect(container.firstElementChild).toBe(region);
    expect(region).toHaveAttribute('aria-live', 'polite');
  });

  it.each<[ToolTarget['kind'], string, string]>([
    ['path', 'notes/plan.md', 'notes/plan.md'],
    ['query', 'TODO in src', 'TODO in src'],
    ['url', 'https://example.com/page', 'https://example.com/page'],
    ['command', 'npm test', '$ npm test'],
    ['point', '512,300 button 1', 'Clicked 512, 300'],
    ['point', '-4,300 button 3', 'Clicked -4, 300'],
    ['point', '512,300', 'Moved to 512, 300'],
    ['point', '512,300 button 9', '512,300 button 9'],
    ['keys', 'ctrl+s', 'Pressed ctrl+s'],
    ['text_length', '42 characters', 'Typed 42 characters'],
    ['text_length', '1 characters', 'Typed 1 character'],
    ['text_length', 'many', 'many'],
    ['scroll', 'up 5 at 1,2', 'Scrolled up 5 at 1, 2'],
    ['scroll', 'down', 'Scrolled down'],
    ['scroll', 'left at 1,2', 'Scrolled left at 1, 2'],
    ['scroll', 'sideways', 'sideways'],
    ['url', '<a href="x">y</a>', '<a href="x">y</a>'],
  ])('shows a %s target %s as %s', (kind, value, text) => {
    render(<ToolProgressList tools={[{ ...READ, target: { kind, value } }]} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
