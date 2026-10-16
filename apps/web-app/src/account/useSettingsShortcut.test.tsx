import { fireEvent, renderHook } from '@testing-library/react';
import { isEditableTarget, isSettingsShortcut, useSettingsShortcut } from './useSettingsShortcut';

function key(init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: ',', cancelable: true, ...init });
}

describe('isSettingsShortcut', () => {
  it('accepts Meta+, on mac and Ctrl+, elsewhere', () => {
    expect(isSettingsShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isSettingsShortcut(key({ ctrlKey: true }), false)).toBe(true);
  });

  it.each([
    ['Ctrl on mac', { ctrlKey: true }, true],
    ['Meta off mac', { metaKey: true }, false],
    ['bare comma', {}, false],
    ['extra Alt', { ctrlKey: true, altKey: true }, false],
    ['extra Shift', { ctrlKey: true, shiftKey: true }, false],
    ['other key', { ctrlKey: true, key: '.' }, false],
    ['repeat', { ctrlKey: true, repeat: true }, false],
  ])('rejects %s', (_name, init, mac) => {
    expect(isSettingsShortcut(key(init), mac)).toBe(false);
  });

  it('rejects an already-handled event', () => {
    const event = key({ ctrlKey: true });
    event.preventDefault();
    expect(isSettingsShortcut(event, false)).toBe(false);
  });
});

describe('isEditableTarget', () => {
  function el(html: string): HTMLElement {
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    return host.firstElementChild as HTMLElement;
  }

  it('is true for inputs, textareas and contenteditable subtrees', () => {
    expect(isEditableTarget(el('<input />'))).toBe(true);
    expect(isEditableTarget(el('<textarea></textarea>'))).toBe(true);
    const editable = el('<div contenteditable="true"><span>x</span></div>');
    expect(isEditableTarget(editable)).toBe(true);
    expect(isEditableTarget(editable.firstElementChild)).toBe(true);
  });

  it('is false for buttons, body, null and contenteditable=false', () => {
    expect(isEditableTarget(el('<button>b</button>'))).toBe(false);
    expect(isEditableTarget(document.body)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(el('<div contenteditable="false"></div>'))).toBe(false);
  });
});

describe('useSettingsShortcut', () => {
  function press(target: Document | Element, init: KeyboardEventInit): boolean {
    return fireEvent.keyDown(target, { key: ',', ...init });
  }

  it.each([
    [true, { metaKey: true }],
    [false, { ctrlKey: true }],
  ])('opens once and prevents default (mac=%s)', (mac, init) => {
    const onOpen = jest.fn();
    renderHook(() => useSettingsShortcut({ enabled: true, open: false, onOpen, mac }));
    expect(press(document, init)).toBe(false);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it.each(['input', 'textarea', 'div'])('ignores keydown from a %s editor', (tag) => {
    const onOpen = jest.fn();
    renderHook(() => useSettingsShortcut({ enabled: true, open: false, onOpen, mac: false }));
    const node = document.createElement(tag);
    if (tag === 'div') node.setAttribute('contenteditable', 'true');
    document.body.appendChild(node);
    expect(press(node, { ctrlKey: true })).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('does not reopen when already open but still prevents default', () => {
    const onOpen = jest.fn();
    renderHook(() => useSettingsShortcut({ enabled: true, open: true, onOpen, mac: false }));
    expect(press(document, { ctrlKey: true })).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('does nothing when disabled', () => {
    const onOpen = jest.fn();
    renderHook(() => useSettingsShortcut({ enabled: false, open: false, onOpen, mac: false }));
    expect(press(document, { ctrlKey: true })).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('uses the latest props without re-adding the listener', () => {
    const add = jest.spyOn(document, 'addEventListener');
    const first = jest.fn();
    const second = jest.fn();
    const { rerender } = renderHook(
      (p: { open: boolean; onOpen: () => void }) =>
        useSettingsShortcut({ enabled: true, mac: false, ...p }),
      { initialProps: { open: false, onOpen: first } },
    );
    const added = add.mock.calls.filter(([type]) => type === 'keydown').length;
    rerender({ open: false, onOpen: second });
    press(document, { ctrlKey: true });
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    rerender({ open: true, onOpen: second });
    press(document, { ctrlKey: true });
    expect(second).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(added);
    add.mockRestore();
  });

  it('removes the listener on unmount', () => {
    const onOpen = jest.fn();
    const { unmount } = renderHook(() =>
      useSettingsShortcut({ enabled: true, open: false, onOpen, mac: false }),
    );
    unmount();
    press(document, { ctrlKey: true });
    expect(onOpen).not.toHaveBeenCalled();
  });
});
