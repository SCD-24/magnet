import { useState, type MouseEvent } from 'react';
import type { License, LicenseState } from '../apiTypes';
import { openSettingsPage, settingsHref } from '../settings/useSettingsRoute';
import { licenseNoticeFor } from './licenseNotice';

/** sessionStorage key; its value is the license state whose notice was dismissed. */
export const LICENSE_NOTICE_DISMISSED_KEY = 'magnet.licenseNotice.dismissed';
const DISMISS_LABEL = 'Dismiss';

function readDismissed(): string | null {
  try {
    return window.sessionStorage.getItem(LICENSE_NOTICE_DISMISSED_KEY);
  } catch {
    return null;
  }
}

function writeDismissed(state: LicenseState): void {
  try {
    window.sessionStorage.setItem(LICENSE_NOTICE_DISMISSED_KEY, state);
  } catch {
    // Storage is unavailable: the dismissal lasts for this mount only.
  }
}

/** Props of LicenseNotice. */
export interface LicenseNoticeProps {
  /** From the session; null when the server does not report license status. */
  license: License | null;
  isAdmin: boolean;
  /** True while the License page is open, where the link would point at itself. */
  onLicensePage?: boolean;
  /** The time in epoch milliseconds (tests); defaults to the clock. */
  now?: number;
}

function openLicense(event: MouseEvent<HTMLAnchorElement>): void {
  const plain = event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (!plain || event.altKey) return;
  event.preventDefault();
  openSettingsPage('license');
}

function useDismissal(state: LicenseState | undefined): [boolean, () => void] {
  const [stored, setStored] = useState(readDismissed);
  const dismiss = (): void => {
    if (state === undefined) return;
    writeDismissed(state);
    setStored(state);
  };
  return [state !== undefined && stored === state, dismiss];
}

function Action({ label }: { label: string }) {
  return (
    <a className="version-banner-action" href={settingsHref('license')} onClick={openLicense}>
      {label}
    </a>
  );
}

function DismissButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="version-banner-dismiss"
      aria-label={DISMISS_LABEL}
      onClick={onClick}
    >
      <span aria-hidden="true">×</span>
    </button>
  );
}

/**
 * A one-row notice about the license, in the style of the version banner. It never blocks
 * anything. Some notices can be dismissed for the browser session; a new state shows again.
 * @param props - the license, whether the viewer is an administrator, and where they are.
 * @returns the notice, or nothing.
 */
export function LicenseNotice({ license, isAdmin, onLicensePage, now }: LicenseNoticeProps) {
  const [mounted] = useState(() => Date.now());
  const [dismissed, dismiss] = useDismissal(license?.state);
  const notice = licenseNoticeFor(license, isAdmin, now ?? mounted);
  if (notice === null || (notice.dismissible && dismissed)) return null;
  return (
    <div className="version-banner license-notice" role="status">
      <p>{notice.text}</p>
      {notice.action !== undefined && !onLicensePage ? <Action label={notice.action} /> : null}
      {notice.dismissible ? <DismissButton onClick={dismiss} /> : null}
    </div>
  );
}
