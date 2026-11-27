import { useState } from 'react';
import type { License } from '../apiTypes';
import { SettingsPage, SettingsSection } from '../settings/SettingsPage';
import { settingsHref } from '../settings/useSettingsRoute';
import { GetKey, UsageReporting } from './GetKey';
import { LicenseDetails } from './LicenseDetails';
import { LicenseStatus } from './LicenseStatus';
import { offersKeySection } from './licenseModel';

/** Props of LicensePage. */
export interface LicensePageProps {
  /** From GET /v1/me; null when the server does not report license status. */
  license: License | null;
  /** The time in epoch milliseconds (tests); defaults to the clock. */
  now?: number;
}

const TITLE = 'License';
const DESCRIPTION = 'Whether this server is registered, and how to register it.';

/** Shown when the server is older than the web app, or could not read its license. */
function NotReported() {
  return (
    <SettingsSection title="Status" headingId="license-status">
      <p className="license-sentence">
        This server does not report license status. Update the server to see it.
      </p>
      <p>
        <a href={settingsHref('about', 'about-update')}>How to update</a>
      </p>
    </SettingsSection>
  );
}

/**
 * The License page of Settings, for administrators: the status, the details, how to get or renew
 * a key and a note on usage reporting. Nothing here changes the server; the key is set in the
 * server's environment. A missing license shows that the server does not report it.
 * @param props - the license from the session.
 * @returns the page.
 */
export function LicensePage({ license, now }: LicensePageProps) {
  const [mounted] = useState(() => Date.now());
  const time = now ?? mounted;
  return (
    <SettingsPage title={TITLE} description={DESCRIPTION}>
      {license === null ? (
        <NotReported />
      ) : (
        <>
          <LicenseStatus license={license} />
          <LicenseDetails license={license} />
          {offersKeySection(license, time) && <GetKey license={license} />}
        </>
      )}
      <UsageReporting />
    </SettingsPage>
  );
}
