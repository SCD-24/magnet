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

type SettingsNavigator = Pick<SettingsRoute, 'page' | 'show'>;

function initialTarget(resume: StepUpState | undefined): SettingsTarget | undefined {
  const link = readSettingsLink();
  if (link) return link;
  return resume?.returnTo === 'settings' ? { tab: 'account' } : undefined;
}

function useSettingsLanding(resume: StepUpState | undefined, ready: boolean): void {
  const [target] = useState(() => initialTarget(resume));
  useEffect(() => {
    if (!ready) return;
    forgetPendingSettings();
    if (!target) return;
    showSettingsLink(target);
    announceAddress();
  }, [ready, target]);
}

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

export function settingsProps(settings: ReturnType<typeof useSettingsWithShortcut>) {
  return {
    refreshing: settings.refreshing,
    onOpenSettings: settings.openSettings,
    onOpenSettingsAt: settings.openSettingsAt,
  };
}
