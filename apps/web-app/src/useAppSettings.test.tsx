import { act, renderHook } from '@testing-library/react';
import { useSettingsRoute } from './settings/useSettingsRoute';
import { useSettingsWithShortcut } from './useAppSettings';

const PENDING_KEY = 'magnet.pendingSettings';

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.sessionStorage.clear();
});

function setup(ready = true) {
  const refresh = jest.fn().mockResolvedValue(undefined);
  const hook = renderHook(
    ({ on }) => {
      const route = useSettingsRoute(on);
      return { route, settings: useSettingsWithShortcut(undefined, refresh, on, route) };
    },
    { initialProps: { on: ready } },
  );
  return { ...hook, refresh };
}

const here = () => window.location.pathname + window.location.hash;

describe('useSettingsWithShortcut', () => {
  it('opens the Account page and refreshes the agents', async () => {
    const { result, refresh } = setup();
    await act(async () => result.current.settings.openSettings());
    expect(here()).toBe('/settings/account');
    expect(result.current.route.page).toBe('account');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('opens the page of the given row and shows the row in the address bar', async () => {
    const { result } = setup();
    await act(async () =>
      result.current.settings.openSettingsAt({ tab: 'account', row: 'web-search' }),
    );
    expect(here()).toBe('/settings/account#web-search');
    await act(async () =>
      result.current.settings.openSettingsAt({ tab: 'about', row: 'about-app' }),
    );
    expect(here()).toBe('/settings/about#about-app');
  });

  it('opens a non-tab page named by the target', async () => {
    const { result } = setup();
    await act(async () =>
      result.current.settings.openSettingsAt({ tab: 'account', page: 'tools' }),
    );
    expect(here()).toBe('/settings/tools');
  });

  it('lands the link kept across sign-in on its page once ready', async () => {
    window.sessionStorage.setItem(PENDING_KEY, '/settings/appearance#appearance-theme');
    const { result, rerender } = setup(false);
    expect(here()).toBe('/');
    rerender({ on: true });
    await act(async () => undefined);
    expect(here()).toBe('/settings/appearance#appearance-theme');
    expect(result.current.route.page).toBe('appearance');
    expect(window.sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it('lands a step-up that returns to settings on the Account page', async () => {
    const refresh = jest.fn().mockResolvedValue(undefined);
    const resume = { approvalId: '', threadId: '', returnTo: 'settings' as const };
    const { result } = renderHook(() => {
      const route = useSettingsRoute(true);
      return { route, settings: useSettingsWithShortcut(resume, refresh, true, route) };
    });
    await act(async () => undefined);
    expect(here()).toBe('/settings/account');
    expect(result.current.route.page).toBe('account');
    expect(refresh).not.toHaveBeenCalled();
  });
});
