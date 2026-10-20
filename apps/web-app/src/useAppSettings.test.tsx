import { act, renderHook } from '@testing-library/react';
import { useSettingsWithShortcut } from './useAppSettings';

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.sessionStorage.clear();
});

function setup() {
  const refresh = jest.fn().mockResolvedValue(undefined);
  return renderHook(() => useSettingsWithShortcut(undefined, refresh, true));
}

describe('useSettingsWithShortcut', () => {
  it('opens Settings with no target by default', async () => {
    const { result } = setup();
    await act(async () => result.current.openSettings());
    expect(result.current.settingsOpen).toBe(true);
    expect(result.current.target).toBeUndefined();
  });

  it('opens Settings at the given row and shows it in the address bar', async () => {
    const { result } = setup();
    await act(async () => result.current.openSettingsAt({ tab: 'account', row: 'web-search' }));
    expect(result.current.settingsOpen).toBe(true);
    expect(result.current.target).toEqual({ tab: 'account', row: 'web-search' });
    expect(window.location.pathname).toBe('/settings');
    expect(window.location.hash).toBe('#web-search');
  });

  it('forgets the row on close, so the next open starts at the top', async () => {
    const { result } = setup();
    await act(async () => result.current.openSettingsAt({ tab: 'account', row: 'web-search' }));
    await act(async () => result.current.setSettingsOpen(false));
    expect(result.current.target).toBeUndefined();
    expect(window.location.pathname).toBe('/');
    await act(async () => result.current.openSettings());
    expect(result.current.target).toBeUndefined();
  });
});
