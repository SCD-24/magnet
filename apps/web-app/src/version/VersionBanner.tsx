import { useState, useSyncExternalStore } from 'react';
import { useSettingsOpener } from '../settingsOpener';
import type { Skew } from './skew';
import { getSkew, subscribeSkew } from './skewState';

/** sessionStorage key that hides the banner for the rest of the browser session. */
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
  } catch {
    // Storage is unavailable: the dismissal lasts for this mount only.
  }
}

function reloadPage(): void {
  window.location.reload();
}

function UpdateAction({ skew, reload }: { skew: Skew; reload: () => void }) {
  const open = useSettingsOpener();
  if (skew === 'web_older') {
    return (
      <button type="button" className="version-banner-action" onClick={reload}>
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

/**
 * Non-blocking notice shown while the web build and the server build differ. Dismissal lasts for
 * the browser session.
 * @param props - reload: reloads the page (injected in tests).
 * @returns the banner, or nothing when the builds match or it was dismissed.
 */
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
