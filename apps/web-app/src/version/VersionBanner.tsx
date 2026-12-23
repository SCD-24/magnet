import { useState, useSyncExternalStore } from 'react';
import { useSettingsOpener } from '../settingsOpener';
import { reloadFresh } from './freshReload';
import type { Skew } from './skew';
import { getSkew, subscribeSkew } from './skewState';

export const VERSION_BANNER_DISMISSED_KEY = 'magnet.versionBanner.dismissed';
const DISMISSED = '1';
const TEXT = "Magnet's server is out of date, so some features may not work.";
const DISMISS_LABEL = 'Dismiss';

function readDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(VERSION_BANNER_DISMISSED_KEY) === DISMISSED;
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  try {
    window.sessionStorage.setItem(VERSION_BANNER_DISMISSED_KEY, DISMISSED);
  } catch {}
}

function reloadPage(): void {
  window.location.reload();
}

function reloadFreshPage(reload: () => void): void {
  reloadFresh(reload).catch(reload);
}

function UpdateAction({ skew, reload }: { skew: Skew; reload: () => void }) {
  const open = useSettingsOpener();
  if (skew === 'web_older') {
    return (
      <button
        type="button"
        className="version-banner-action"
        onClick={() => reloadFreshPage(reload)}
      >
        Reload
      </button>
    );
  }
  return (
    <button
      type="button"
      className="version-banner-action"
      onClick={() => open?.({ tab: 'about', row: 'about-update' })}
    >
      How to update
    </button>
  );
}

export function VersionBanner({ reload = reloadPage }: { reload?: () => void }) {
  const skew = useSyncExternalStore(subscribeSkew, getSkew);
  const [dismissed, setDismissed] = useState(readDismissed);
  if (skew === 'none' || dismissed) return null;
  const dismiss = (): void => {
    writeDismissed();
    setDismissed(true);
  };
  return (
    <div className="version-banner" role="status">
      <p>{TEXT}</p>
      <UpdateAction skew={skew} reload={reload} />
      <button
        type="button"
        className="version-banner-dismiss"
        aria-label={DISMISS_LABEL}
        onClick={dismiss}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}
