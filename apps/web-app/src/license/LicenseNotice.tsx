import type { MouseEvent } from 'react';
import type { License } from '../apiTypes';
import { openSettingsPage, settingsHref } from '../settings/useSettingsRoute';
import { licenseNoticeFor } from './licenseNotice';

export interface LicenseNoticeProps {
  license: License | null;
  isAdmin: boolean;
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
