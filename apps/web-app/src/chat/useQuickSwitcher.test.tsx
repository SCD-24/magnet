import { act, renderHook } from '@testing-library/react';
import { loadRecents } from './quickSwitcherRecents';
import { shortcutLabel, useQuickSwitcher } from './useQuickSwitcher';

function setPlatform(platform: string): void {
  jest.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
}

function press(init: KeyboardEventInit, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'k',
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function setup(scope = 'ann') {
  return renderHook(() => useQuickSwitcher({ scope }));
}

beforeEach(() => {
  window.localStorage.clear();
  setPlatform('Linux x86_64');
});
afterEach(() => {
  jest.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('shortcut', () => {
  it('opens and toggles with Ctrl+K off mac', () => {
    const { result } = setup();
    expect(shortcutLabel()).toBe('Ctrl+K');
    const event = press({ ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(result.current.open).toBe(true);
    press({ ctrlKey: true, key: 'K' });
    expect(result.current.open).toBe(false);
  });

  it('opens and toggles with Cmd+K on mac', () => {
    setPlatform('MacIntel');
    const { result } = setup();
    expect(shortcutLabel()).toBe('⌘K');
    press({ ctrlKey: true });
    expect(result.current.open).toBe(false);
    press({ metaKey: true });
    expect(result.current.open).toBe(true);
    press({ metaKey: true });
    expect(result.current.open).toBe(false);
  });

  it.each([
    ['Shift', { ctrlKey: true, shiftKey: true }],
    ['Alt', { ctrlKey: true, altKey: true }],
    ['meta and ctrl', { ctrlKey: true, metaKey: true }],
    ['meta only', { metaKey: true }],
    ['repeat', { ctrlKey: true, repeat: true }],
  ])('ignores %s', (_name, init) => {
    const { result } = setup();
    const event = press(init);
    expect(result.current.open).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it('works from a textarea', () => {
    const { result } = setup();
    const area = document.body.appendChild(document.createElement('textarea'));
    area.focus();
    press({ ctrlKey: true }, area);
    expect(result.current.open).toBe(true);
  });

  it('is blocked by another aria-modal', () => {
    const { result } = setup();
    document.body.insertAdjacentHTML('beforeend', "<div aria-modal='true'></div>");
    const event = press({ ctrlKey: true });
    expect(result.current.open).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it('is not blocked by its own dialog', () => {
    const { result } = setup();
    document.body.insertAdjacentHTML(
      'beforeend',
      "<div aria-modal='true' data-quick-switcher></div>",
    );
    press({ ctrlKey: true });
    expect(result.current.open).toBe(true);
  });

  it('is blocked by focus in an interactive live view', () => {
    const { result } = setup();
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div data-interactive="true"><button id="inner">x</button></div>',
    );
    document.getElementById('inner')?.focus();
    const event = press({ ctrlKey: true });
    expect(result.current.open).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('recents', () => {
  it('puts the latest first, unique, capped at 20 and persisted per scope', () => {
    const { result } = setup();
    for (let i = 0; i < 25; i += 1) act(() => result.current.pushRecent(`a${i}`));
    act(() => result.current.pushRecent('a10'));
    expect(result.current.recents).toHaveLength(20);
    expect(result.current.recents[0]).toBe('a10');
    expect(new Set(result.current.recents).size).toBe(20);
    expect(loadRecents('ann')).toEqual(result.current.recents);
    expect(loadRecents('bob')).toEqual([]);
    expect(Object.keys(window.localStorage)[0]).toContain('quickSwitcher.recent');
  });

  it('restores stored recents', () => {
    window.localStorage.setItem('magnet.quickSwitcher.recent.ann', '["x","y"]');
    expect(setup().result.current.recents).toEqual(['x', 'y']);
  });

  it.each(['not json', '{"a":1}', '[1,"z",null]'])('tolerates corrupt storage %s', (raw) => {
    window.localStorage.setItem('magnet.quickSwitcher.recent.ann', raw);
    const expected = raw === '[1,"z",null]' ? ['z'] : [];
    expect(setup().result.current.recents).toEqual(expected);
  });

  it('works with unavailable storage', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const { result } = setup();
    act(() => result.current.pushRecent('a'));
    expect(result.current.recents).toEqual(['a']);
  });
});

describe('focus restore', () => {
  function mount() {
    document.body.innerHTML =
      '<button id="origin">o</button><textarea aria-label="Message" id="composer"></textarea>';
    const origin = document.getElementById('origin') as HTMLElement;
    origin.focus();
    return { origin, composer: document.getElementById('composer') as HTMLElement };
  }

  it('restores focus to the previously focused element', () => {
    const { origin } = mount();
    const { result } = setup();
    act(() => result.current.show());
    (document.activeElement as HTMLElement).blur();
    act(() => result.current.hide());
    expect(document.activeElement).toBe(origin);
    expect(result.current.open).toBe(false);
  });

  it('focuses the composer when asked', () => {
    const { composer } = mount();
    const { result } = setup();
    act(() => result.current.show());
    act(() => result.current.hide({ focusComposer: true }));
    expect(document.activeElement).toBe(composer);
  });

  it('falls back to the origin when there is no composer', () => {
    const { origin, composer } = mount();
    const { result } = setup();
    act(() => result.current.show());
    composer.remove();
    act(() => result.current.hide({ focusComposer: true }));
    expect(document.activeElement).toBe(origin);
  });

  it('does not focus an element that left the document', () => {
    const { origin } = mount();
    const { result } = setup();
    act(() => result.current.show());
    origin.remove();
    expect(() => act(() => result.current.hide())).not.toThrow();
  });
});
