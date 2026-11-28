import type { MouseEvent } from 'react';
import type { License } from '../apiTypes';
import { openSettingsPage, settingsHref } from '../settings/useSettingsRoute';
import { licenseNoticeFor } from './licenseNotice';

/** Props of LicenseNotice. */
export interface LicenseNoticeProps {
  /** From the session; null when the server does not report license status. */
  license: License | null;
  isAdmin: boolean;
  /** True while the License page is open, where the link would point at itself. */
  onLicensePage?: boolean;
}

function openLicense(event: MouseEvent<HTMLAnchorElement>): void {
  const plain = event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (!plain || event.altKey) return;
  event.preventDefault();
  openSettingsPage('license');
}

function Action({ label }: { label: string }) {
  return (
    <a className="version-banner-action" href={settingsHref('license')} onClick={openLicense}>
      {label}
    </a>
  );
}

/**
 * A one-row notice about the license, in the style of the version banner. It never blocks
 * anything and stays until the license is active.
 * @param props - the license, whether the viewer is an administrator, and where they are.
 * @returns the notice, or nothing.
 */
export function LicenseNotice({ license, isAdmin, onLicensePage }: LicenseNoticeProps) {
  const notice = licenseNoticeFor(license, isAdmin);
  if (notice === null) return null;
  return (
    <div className="version-banner license-notice" role="status">
      <p>{notice.text}</p>
      {notice.action !== undefined && !onLicensePage ? <Action label={notice.action} /> : null}
    </div>
  );
}
