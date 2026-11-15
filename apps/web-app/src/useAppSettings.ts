import { useEffect, useRef, useState } from 'react';
import { useSettingsShortcut } from './account/useSettingsShortcut';
import type { StepUpState } from './auth';
import { announceAddress, type SettingsRoute } from './settings/useSettingsRoute';
import {
  forgetPendingSettings,
  pageOfTarget,
  readSettingsLink,
  showSettingsLink,
  type SettingsTarget,
} from './settingsLink';
import { useMounted } from './useMounted';

/** The settings route controls this hook drives. */
type SettingsNavigator = Pick<SettingsRoute, 'page' | 'show'>;

/** Where Settings opens on load: the link kept across sign-in, or Account after a step-up. */
function initialTarget(resume: StepUpState | undefined): SettingsTarget | undefined {
  const link = readSettingsLink();
  if (link) return link;
  return resume?.returnTo === 'settings' ? { tab: 'account' } : undefined;
}

/**
 * Lands a settings link kept across sign-in, or a step-up that returns to Settings, on its page
 * once the session is ready. The value kept across sign-in is then dropped.
 * @param resume - step-up state returned by a redirect callback.
 * @param ready - true once the user is signed in.
 */
function useSettingsLanding(resume: StepUpState | undefined, ready: boolean): void {
  const [target] = useState(() => initialTarget(resume));
  useEffect(() => {
    if (!ready) return;
    forgetPendingSettings();
    if (!target) return;
    // Replaces the address (no history entry) unless it already names a settings page.
    showSettingsLink(target);
    announceAddress();
  }, [ready, target]);
}

/**
 * Settings opening. User-opened settings refetch the agents first (Account waits for it); the
 * landing from a redirect resume or a settings link does not.
 * @param resume - step-up state returned by a redirect callback.
 * @param refresh - reloads the session's agents in the background.
 * @param ready - true once the user is signed in.
 * @param route - the settings route that shows the page.
 * @returns the refreshing flag and the open handlers.
 */
function useSettings(
  resume: StepUpState | undefined,
  refresh: () => Promise<void>,
  ready: boolean,
  route: SettingsNavigator,
) {
  useSettingsLanding(resume, ready);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useMounted();
  const latest = useRef(0);
  const open = (next?: SettingsTarget): void => {
    const id = ++latest.current;
    setRefreshing(true);
    void refresh().finally(() => {
      if (mounted.current && id === latest.current) setRefreshing(false);
    });
    route.show(next ? pageOfTarget(next) : 'account', next?.row);
  };
  const openSettings = (): void => open();
  return { refreshing, openSettings, openSettingsAt: open };
}

/**
 * Settings opening plus the Cmd/Ctrl+, shortcut, which reuses the account menu's open handler.
 * @param resume - step-up state returned by a redirect callback.
 * @param refresh - reloads the session's agents in the background.
 * @param enabled - whether the shortcut is active (signed in).
 * @param route - the settings route that shows the page.
 * @returns the settings state from {@link useSettings}.
 */
export function useSettingsWithShortcut(
  resume: StepUpState | undefined,
  refresh: () => Promise<void>,
  enabled: boolean,
  route: SettingsNavigator,
) {
  const settings = useSettings(resume, refresh, enabled, route);
  useSettingsShortcut({
    enabled,
    open: route.page === 'account',
    onOpen: settings.openSettings,
  });
  return settings;
}

/**
 * Maps the settings state onto the body's settings props.
 * @param settings - state from {@link useSettingsWithShortcut}.
 * @returns the settings-related Body props.
 */
export function settingsProps(settings: ReturnType<typeof useSettingsWithShortcut>) {
  return {
    refreshing: settings.refreshing,
    onOpenSettings: settings.openSettings,
    onOpenSettingsAt: settings.openSettingsAt,
  };
}
