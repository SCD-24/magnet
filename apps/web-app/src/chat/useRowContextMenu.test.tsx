import { act, fireEvent, render, screen } from '@testing-library/react';
import { installPointerEvent } from '../test/installPointerEvent';
import { LONG_PRESS_MS, MOVE_TOLERANCE_PX, useRowContextMenu } from './useRowContextMenu';

const onClick = jest.fn();

function Harness() {
  const { target, rowProps, close } = useRowContextMenu();
  return (
    <div>
      <button type="button" onClick={onClick} {...rowProps('a')}>
        row
      </button>
      {target && (
        <button type="button" onClick={close}>
          {`open ${target.agentId} ${String(target.x)},${String(target.y)}`}
        </button>
      )}
    </div>
  );
}

const TOUCH = { pointerType: 'touch', clientX: 1, clientY: 2 };
const opened = () => screen.queryByText(/^open/);

function advance(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

beforeAll(installPointerEvent);
beforeEach(() => {
  jest.useFakeTimers();
  onClick.mockClear();
});
afterEach(() => jest.useRealTimers());

describe('useRowContextMenu keyboard and mouse', () => {
  it('opens on contextmenu at the pointer coordinates and prevents default', () => {
    render(<Harness />);
    const notPrevented = fireEvent.contextMenu(screen.getByText('row'), { clientX: 5, clientY: 6 });
    expect(notPrevented).toBe(false);
    expect(screen.getByText('open a 5,6')).toBeInTheDocument();
  });

  it('opens on Shift+F10 and the ContextMenu key, not on plain F10', () => {
    render(<Harness />);
    const row = screen.getByText('row');
    fireEvent.keyDown(row, { key: 'F10' });
    expect(opened()).toBeNull();
    expect(fireEvent.keyDown(row, { key: 'F10', shiftKey: true })).toBe(false);
    expect(opened()).toHaveTextContent('open a 0,0');
    fireEvent.click(screen.getByText(/^open a/));
    expect(opened()).toBeNull();
    fireEvent.keyDown(row, { key: 'ContextMenu' });
    expect(opened()).toBeInTheDocument();
  });

  it('ignores the contextmenu echo of a keyboard open in the same tick', () => {
    render(<Harness />);
    const row = screen.getByText('row');
    fireEvent.keyDown(row, { key: 'ContextMenu' });
    fireEvent.contextMenu(row, { clientX: 50, clientY: 60 });
    expect(screen.getByText('open a 0,0')).toBeInTheDocument();
    advance(0);
    fireEvent.contextMenu(row, { clientX: 50, clientY: 60 });
    expect(screen.getByText('open a 50,60')).toBeInTheDocument();
  });
});

describe('useRowContextMenu long press', () => {
  it('opens at LONG_PRESS_MS but not one millisecond earlier', () => {
    render(<Harness />);
    fireEvent.pointerDown(screen.getByText('row'), TOUCH);
    advance(LONG_PRESS_MS - 1);
    expect(opened()).toBeNull();
    advance(1);
    expect(screen.getByText('open a 1,2')).toBeInTheDocument();
  });

  it('swallows the click that follows a long press, once', () => {
    render(<Harness />);
    const row = screen.getByText('row');
    fireEvent.pointerDown(row, TOUCH);
    advance(LONG_PRESS_MS);
    fireEvent.pointerUp(row, TOUCH);
    fireEvent.click(row);
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(row);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('is cancelled by pointerup, pointercancel and movement beyond the tolerance', () => {
    render(<Harness />);
    const row = screen.getByText('row');
    fireEvent.pointerDown(row, TOUCH);
    fireEvent.pointerUp(row, TOUCH);
    fireEvent.pointerDown(row, TOUCH);
    fireEvent.pointerCancel(row, TOUCH);
    fireEvent.pointerDown(row, TOUCH);
    fireEvent.pointerMove(row, { ...TOUCH, clientX: 1 + MOVE_TOLERANCE_PX + 1 });
    advance(LONG_PRESS_MS * 2);
    expect(opened()).toBeNull();
  });

  it('tolerates small movement', () => {
    render(<Harness />);
    const row = screen.getByText('row');
    fireEvent.pointerDown(row, TOUCH);
    fireEvent.pointerMove(row, { ...TOUCH, clientX: 1 + MOVE_TOLERANCE_PX });
    advance(LONG_PRESS_MS);
    expect(opened()).toBeInTheDocument();
  });

  it('does not long-press for a mouse pointer', () => {
    render(<Harness />);
    fireEvent.pointerDown(screen.getByText('row'), { ...TOUCH, pointerType: 'mouse' });
    advance(LONG_PRESS_MS * 2);
    expect(opened()).toBeNull();
  });

  it('clears the timer on unmount', () => {
    const { unmount } = render(<Harness />);
    fireEvent.pointerDown(screen.getByText('row'), TOUCH);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });
});
