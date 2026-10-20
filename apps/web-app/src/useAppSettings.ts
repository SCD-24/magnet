import { useEffect, useRef, useState } from 'react';
import { useSettingsShortcut } from './account/useSettingsShortcut';
import type { StepUpState } from './auth';
import {
  clearSettingsLink,
  forgetPendingSettings,
  readSettingsLink,
  showSettingsLink,
} from './settingsLink';
import type { SettingsTarget } from './settingsLink';

/**
 * Deep-link target of `/settings#<id>`, read once. The value kept across sign-in is dropped once
 * the session is ready.
 * @param ready - true once the user is signed in.
 * @returns the target and a function that forgets it.
 */
function useSettingsTarget(ready: boolean) {
  const [target, setTarget] = useState(readSettingsLink);
  useEffect(() => {
    if (!ready) return;
    forgetPendingSettings();
    if (target) showSettingsLink(target);
  }, [ready, target]);
  return { target, set: setTarget, forget: () => setTarget(undefined) };
}

function useSettingsOpen(resume: StepUpState | undefined, ready: boolean) {
  const link = useSettingsTarget(ready);
  const [settingsOpen, setOpen] = useState(
    () => resume?.returnTo === 'settings' || link.target !== undefined,
  );
  const setSettingsOpen = (open: boolean): void => {
    if (!open) {
      clearSettingsLink();
      link.forget();
    }
    setOpen(open);
  };
  return { settingsOpen, setSettingsOpen, target: link.target, setTarget: link.set };
}

/** A ref that is true while the component is mounted. */
function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/**
 * Settings modal state. User-opened settings refetch the agents first; the initial open from a
 * redirect resume or a settings deep link does not.
 * @param resume - step-up state returned by a redirect callback.
 * @param refresh - reloads the session's agents in the background.
 * @param ready - true once the user is signed in.
 * @returns open/refreshing flags, the deep-link target and the open/close handlers.
 */
function useSettings(
  resume: StepUpState | undefined,
  refresh: () => Promise<void>,
  ready: boolean,
) {
  const { settingsOpen, setSettingsOpen, target, setTarget } = useSettingsOpen(resume, ready);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useMounted();
  const latest = useRef(0);
  const open = (next?: SettingsTarget): void => {
    const id = ++latest.current;
    setTarget(next);
    setRefreshing(true);
    setSettingsOpen(true);
    void refresh().finally(() => {
      if (mounted.current && id === latest.current) setRefreshing(false);
    });
  };
  const openSettings = (): void => open();
  return { settingsOpen, setSettingsOpen, refreshing, openSettings, openSettingsAt: open, target };
}

/**
 * Settings state plus the Cmd/Ctrl+, shortcut, which reuses the account menu's open handler.
 * @param resume - step-up state returned by a redirect callback.
 * @param refresh - reloads the session's agents in the background.
 * @param enabled - whether the shortcut is active (signed in).
 * @returns the settings state from {@link useSettings}.
 */
export function useSettingsWithShortcut(
  resume: StepUpState | undefined,
  refresh: () => Promise<void>,
  enabled: boolean,
) {
  const settings = useSettings(resume, refresh, enabled);
  useSettingsShortcut({
    enabled,
    open: settings.settingsOpen,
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
    settingsOpen: settings.settingsOpen,
    onSettingsOpen: settings.setSettingsOpen,
    refreshing: settings.refreshing,
    onOpenSettings: settings.openSettings,
    onOpenSettingsAt: settings.openSettingsAt,
    settingsTarget: settings.target,
  };
}
