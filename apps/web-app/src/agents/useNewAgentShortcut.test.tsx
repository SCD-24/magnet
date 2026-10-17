import { fireEvent, renderHook } from '@testing-library/react';
import { isNewAgentShortcut, useNewAgentShortcut } from './useNewAgentShortcut';

function key(init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: 'n', cancelable: true, ...init });
}

describe('isNewAgentShortcut', () => {
  it('accepts Meta+N on mac and Ctrl+N elsewhere', () => {
    expect(isNewAgentShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isNewAgentShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isNewAgentShortcut(key({ ctrlKey: true, key: 'N' }), false)).toBe(true);
  });

  it.each([
    ['Ctrl on mac', { ctrlKey: true }, true],
    ['Meta off mac', { metaKey: true }, false],
    ['bare n', {}, false],
    ['extra Alt', { ctrlKey: true, altKey: true }, false],
    ['extra Shift', { ctrlKey: true, shiftKey: true }, false],
    ['other key', { ctrlKey: true, key: 'm' }, false],
    ['repeat', { ctrlKey: true, repeat: true }, false],
  ])('rejects %s', (_name, init, mac) => {
    expect(isNewAgentShortcut(key(init), mac)).toBe(false);
  });
});

describe('useNewAgentShortcut', () => {
  it('opens on Ctrl+N, even from a text field, and prevents the browser default', () => {
    const onOpen = jest.fn();
    renderHook(() => useNewAgentShortcut({ enabled: true, blocked: false, onOpen, mac: false }));
    const input = document.body.appendChild(document.createElement('input'));
    const event = key({ ctrlKey: true, bubbles: true });
    input.dispatchEvent(event);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    input.remove();
  });

  it('does nothing while a modal is open or when disabled', () => {
    const onOpen = jest.fn();
    const blocked = renderHook(() =>
      useNewAgentShortcut({ enabled: true, blocked: true, onOpen, mac: false }),
    );
    fireEvent.keyDown(document, { key: 'n', ctrlKey: true });
    blocked.unmount();
    renderHook(() => useNewAgentShortcut({ enabled: false, blocked: false, onOpen, mac: false }));
    fireEvent.keyDown(document, { key: 'n', ctrlKey: true });
    expect(onOpen).not.toHaveBeenCalled();
  });
});
