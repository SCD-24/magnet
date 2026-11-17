import { act, fireEvent, renderHook } from '@testing-library/react';
import { shownTab, useAgentPanel } from './useAgentPanel';

type Listener = (event: { matches: boolean }) => void;

function stubMatchMedia(matches: boolean) {
  const listeners = new Set<Listener>();
  window.matchMedia = jest.fn().mockImplementation(() => ({
    matches,
    addEventListener: (_type: string, cb: Listener) => listeners.add(cb),
    removeEventListener: (_type: string, cb: Listener) => listeners.delete(cb),
  })) as never;
  return (next: boolean) => listeners.forEach((cb) => cb({ matches: next }));
}

function setPlatform(platform: string): void {
  Object.defineProperty(window.navigator, 'platform', { value: platform, configurable: true });
  Object.defineProperty(window.navigator, 'userAgent', { value: platform, configurable: true });
}

function press(init: KeyboardEventInit): void {
  fireEvent.keyDown(document, init);
}

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
  document.body.innerHTML = '';
  setPlatform('Linux x86_64');
});

describe('useAgentPanel shortcut', () => {
  it('toggles on Ctrl+Shift+I off Apple platforms and ignores Cmd', () => {
    setPlatform('Linux x86_64');
    const { result } = renderHook(() => useAgentPanel());
    press({ key: 'I', ctrlKey: true, shiftKey: true });
    expect(result.current.open).toBe(true);
    press({ key: 'i', metaKey: true, shiftKey: true });
    expect(result.current.open).toBe(true);
    press({ key: 'i', ctrlKey: true, shiftKey: true });
    expect(result.current.open).toBe(false);
  });

  it('toggles on Cmd+Shift+I on Apple platforms and ignores Ctrl', () => {
    setPlatform('MacIntel');
    const { result } = renderHook(() => useAgentPanel());
    press({ key: 'i', ctrlKey: true, shiftKey: true });
    expect(result.current.open).toBe(false);
    press({ key: 'i', metaKey: true, shiftKey: true });
    expect(result.current.open).toBe(true);
  });
});

describe('useAgentPanel escape and focus', () => {
  function setup() {
    const button = document.createElement('button');
    button.setAttribute('data-agent-panel-trigger', '');
    document.body.append(button);
    const hook = renderHook(() => useAgentPanel());
    return { button, ...hook };
  }

  it('closes on Escape and restores focus to the opener', () => {
    const { button, result } = setup();
    act(() => result.current.toggle(button));
    press({ key: 'Escape' });
    expect(result.current.open).toBe(false);
    expect(button).toHaveFocus();
  });

  it('ignores Escape when closed, defaultPrevented or under another modal', () => {
    const { button, result } = setup();
    press({ key: 'Escape' });
    act(() => result.current.toggle(button));
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    document.body.append(modal);
    press({ key: 'Escape' });
    expect(result.current.open).toBe(true);
    modal.remove();
    const prevented = new KeyboardEvent('keydown', {
      key: 'Escape',
      cancelable: true,
      bubbles: true,
    });
    prevented.preventDefault();
    act(() => {
      document.dispatchEvent(prevented);
    });
    expect(result.current.open).toBe(true);
  });

  it('falls back to the first trigger when the opener is gone', () => {
    const { button, result } = setup();
    const gone = document.createElement('button');
    document.body.append(gone);
    act(() => result.current.toggle(gone));
    gone.remove();
    act(() => result.current.close());
    expect(button).toHaveFocus();
  });

  it('remembers the active element when opened without an opener', () => {
    const { button, result } = setup();
    button.focus();
    press({ key: 'i', ctrlKey: true, shiftKey: true });
    document.body.focus();
    act(() => result.current.close());
    expect(button).toHaveFocus();
  });
});

describe('useAgentPanel section', () => {
  it('records the section on open and clears it on close', () => {
    const { result } = renderHook(() => useAgentPanel());
    expect(result.current.section).toBeNull();
    act(() => result.current.toggle(null, 'model'));
    expect(result.current.section).toBe('model');
    act(() => result.current.toggle());
    expect(result.current.open).toBe(false);
    expect(result.current.section).toBeNull();
  });

  it('records the notifications section too', () => {
    const { result } = renderHook(() => useAgentPanel());
    act(() => result.current.toggle(null, 'notifications'));
    expect(result.current.section).toBe('notifications');
  });

  it('opens without a section from the shortcut', () => {
    const { result } = renderHook(() => useAgentPanel());
    press({ key: 'i', ctrlKey: true, shiftKey: true });
    expect(result.current.open).toBe(true);
    expect(result.current.section).toBeNull();
  });
});

describe('useAgentPanel tab', () => {
  it('defaults to Overview and opens on the tab that holds the section', () => {
    const { result } = renderHook(() => useAgentPanel('A1'));
    expect(result.current.tab).toBe('overview');
    act(() => result.current.toggle(null, 'computer'));
    expect(result.current.tab).toBe('computer');
    expect(result.current.section).toBe('computer');
    act(() => result.current.toggle());
    act(() => result.current.toggle(null, 'notifications'));
    expect(result.current.tab).toBe('overview');
  });

  it('remembers the last tab per agent for the session, across close and reopen', () => {
    const { result, rerender } = renderHook(({ id }) => useAgentPanel(id), {
      initialProps: { id: 'A1' },
    });
    act(() => result.current.toggle());
    act(() => result.current.setTab('routines'));
    expect(result.current.tab).toBe('routines');
    rerender({ id: 'A2' });
    expect(result.current.tab).toBe('overview');
    act(() => result.current.setTab('computer'));
    rerender({ id: 'A1' });
    expect(result.current.tab).toBe('routines');
    act(() => result.current.toggle());
    act(() => result.current.toggle());
    expect(result.current.tab).toBe('routines');
  });

  it('shows a remembered Plans tab only for an agent with plans, else Overview', () => {
    const { result } = renderHook(() => useAgentPanel('A1'));
    act(() => result.current.setTab('plans'));
    expect(result.current.tab).toBe('plans');
    expect(shownTab(result.current.tab, true)).toBe('plans');
    expect(shownTab(result.current.tab, false)).toBe('overview');
    expect(shownTab('routines', false)).toBe('routines');
  });
});

describe('useAgentPanel narrow', () => {
  it('is false when matchMedia is missing', () => {
    const { result } = renderHook(() => useAgentPanel());
    expect(result.current.narrow).toBe(false);
  });

  it('reads the media query and follows changes', () => {
    const emit = stubMatchMedia(true);
    const { result } = renderHook(() => useAgentPanel());
    expect(window.matchMedia).toHaveBeenCalledWith('(max-width: 639px)');
    expect(result.current.narrow).toBe(true);
    act(() => emit(false));
    expect(result.current.narrow).toBe(false);
  });
});
