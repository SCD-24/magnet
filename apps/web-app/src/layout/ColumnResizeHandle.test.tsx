import { fireEvent, render, screen } from '@testing-library/react';
import { ColumnResizeHandle } from './ColumnResizeHandle';
import { columnWidthsKey } from './columnWidths';
import { useChatColumns } from './useResizableColumns';

function dispatchPointer(
  target: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: { clientX: number; pointerId?: number; button?: number },
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  fireEvent(target, event);
}

function ChatColumnsHarness({
  panelOpen,
  resizable = true,
}: {
  panelOpen: boolean;
  resizable?: boolean;
}) {
  const columns = useChatColumns({ scope: 'test-scope', panelOpen, active: resizable });
  return (
    <div
      ref={columns.containerRef}
      data-testid="chat-grid"
      style={columns.style}
      data-resizing={columns.resizing ? 'true' : undefined}
    >
      {resizable && (
        <ColumnResizeHandle
          edge="left"
          label="Resize agents and rooms sidebar"
          offsetCssVar="--rail-width"
          onDragStateChange={columns.setResizing}
          {...columns.rail}
        />
      )}
      {panelOpen && resizable && (
        <ColumnResizeHandle
          edge="right"
          label="Resize agent details panel"
          offsetCssVar="--agent-panel-width"
          onDragStateChange={columns.setResizing}
          {...columns.panel}
        />
      )}
    </div>
  );
}

describe('ColumnResizeHandle', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('drags a left-edge handle wider on rightward pointer movement and resets on double-click', () => {
    const onChange = jest.fn();
    const onReset = jest.fn();
    const onDragStateChange = jest.fn();
    render(
      <ColumnResizeHandle
        edge="left"
        label="Resize agents sidebar"
        value={248}
        min={180}
        max={480}
        offsetCssVar="--rail-width"
        onChange={onChange}
        onReset={onReset}
        onDragStateChange={onDragStateChange}
      />,
    );
    const sep = screen.getByRole('separator', { name: 'Resize agents sidebar' });
    expect(sep).toHaveAttribute('aria-orientation', 'vertical');
    expect(sep).toHaveAttribute('aria-valuetext', '248 pixels wide');
    expect(sep).toHaveAttribute('aria-valuenow', '248');
    expect(sep).toHaveAttribute('aria-valuemin', '180');
    expect(sep).toHaveAttribute('aria-valuemax', '480');

    dispatchPointer(sep, 'pointerdown', { button: 0, pointerId: 1, clientX: 250 });
    expect(onDragStateChange).toHaveBeenCalledWith(true);
    expect(sep).toHaveAttribute('data-dragging', 'true');

    dispatchPointer(sep, 'pointermove', { pointerId: 1, clientX: 300 });
    expect(onChange).toHaveBeenLastCalledWith(298);

    dispatchPointer(sep, 'pointermove', { pointerId: 1, clientX: 900 });
    expect(onChange).toHaveBeenLastCalledWith(480);

    dispatchPointer(sep, 'pointerup', { pointerId: 1, clientX: 900 });
    expect(onDragStateChange).toHaveBeenLastCalledWith(false);
    expect(sep).not.toHaveAttribute('data-dragging');

    fireEvent.doubleClick(sep);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('widens a right-edge panel when dragged left and supports keyboard arrows, Home, End, and Enter', () => {
    const onChange = jest.fn();
    const onReset = jest.fn();
    render(
      <ColumnResizeHandle
        edge="right"
        label="Resize agent details panel"
        value={360}
        min={280}
        max={720}
        offsetCssVar="--agent-panel-width"
        onChange={onChange}
        onReset={onReset}
      />,
    );
    const sep = screen.getByRole('separator', { name: 'Resize agent details panel' });

    dispatchPointer(sep, 'pointerdown', { button: 0, pointerId: 2, clientX: 900 });
    dispatchPointer(sep, 'pointermove', { pointerId: 2, clientX: 840 });
    expect(onChange).toHaveBeenLastCalledWith(420);
    dispatchPointer(sep, 'pointerup', { pointerId: 2, clientX: 840 });

    onChange.mockClear();
    fireEvent.keyDown(sep, { key: 'ArrowUp' });
    expect(onChange).not.toHaveBeenCalled();
    expect(onReset).not.toHaveBeenCalled();

    fireEvent.keyDown(sep, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith(376);
    fireEvent.keyDown(sep, { key: 'ArrowRight', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(312);
    fireEvent.keyDown(sep, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith(280);
    fireEvent.keyDown(sep, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith(720);
    fireEvent.keyDown(sep, { key: 'Enter' });
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('updates CSS custom properties, clamps to viewport width, and persists via useChatColumns', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    render(<ChatColumnsHarness panelOpen />);
    const grid = screen.getByTestId('chat-grid');
    const railHandle = screen.getByRole('separator', { name: 'Resize agents and rooms sidebar' });
    const panelHandle = screen.getByRole('separator', { name: 'Resize agent details panel' });

    dispatchPointer(railHandle, 'pointerdown', { clientX: 248, pointerId: 3 });
    expect(grid).toHaveAttribute('data-resizing', 'true');
    dispatchPointer(railHandle, 'pointermove', { clientX: 308, pointerId: 3 });
    dispatchPointer(railHandle, 'pointerup', { clientX: 308, pointerId: 3 });
    expect(grid).not.toHaveAttribute('data-resizing');
    expect(grid.style.getPropertyValue('--rail-width')).toBe('308px');

    dispatchPointer(panelHandle, 'pointerdown', { clientX: 900, pointerId: 4 });
    dispatchPointer(panelHandle, 'pointermove', { clientX: 840, pointerId: 4 });
    dispatchPointer(panelHandle, 'pointerup', { clientX: 840, pointerId: 4 });
    expect(grid.style.getPropertyValue('--agent-panel-width')).toBe('420px');

    expect(JSON.parse(window.localStorage.getItem(columnWidthsKey('test-scope')) ?? '{}')).toEqual({
      rail: 308,
      panel: 420,
    });

    fireEvent.doubleClick(railHandle);
    expect(grid.style.getPropertyValue('--rail-width')).toBe('');
  });

  it('leaves resizing mode when the agent panel closes during a drag of its handle', () => {
    const { rerender } = render(<ChatColumnsHarness panelOpen />);
    const grid = screen.getByTestId('chat-grid');
    const panelHandle = screen.getByRole('separator', { name: 'Resize agent details panel' });
    dispatchPointer(panelHandle, 'pointerdown', { clientX: 900 });
    expect(grid).toHaveAttribute('data-resizing', 'true');

    rerender(<ChatColumnsHarness panelOpen={false} />);

    expect(panelHandle).not.toBeInTheDocument();
    expect(grid).not.toHaveAttribute('data-resizing');
  });

  it('leaves resizing mode when the window crosses the breakpoint during a drag', () => {
    const { rerender } = render(<ChatColumnsHarness panelOpen />);
    const grid = screen.getByTestId('chat-grid');
    const railHandle = screen.getByRole('separator', { name: 'Resize agents and rooms sidebar' });
    dispatchPointer(railHandle, 'pointerdown', { clientX: 248 });
    expect(grid).toHaveAttribute('data-resizing', 'true');

    rerender(<ChatColumnsHarness panelOpen resizable={false} />);

    expect(railHandle).not.toBeInTheDocument();
    expect(grid).not.toHaveAttribute('data-resizing');
  });

  it('stays in resizing mode when a handle that is not being dragged disappears', () => {
    const { rerender } = render(<ChatColumnsHarness panelOpen />);
    const grid = screen.getByTestId('chat-grid');
    const railHandle = screen.getByRole('separator', { name: 'Resize agents and rooms sidebar' });
    dispatchPointer(railHandle, 'pointerdown', { clientX: 248 });

    rerender(<ChatColumnsHarness panelOpen={false} />);

    expect(grid).toHaveAttribute('data-resizing', 'true');
  });
});
