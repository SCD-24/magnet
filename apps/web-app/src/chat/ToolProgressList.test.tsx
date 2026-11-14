import { render, screen } from '@testing-library/react';
import { ToolProgressList } from './ToolProgressList';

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
});
