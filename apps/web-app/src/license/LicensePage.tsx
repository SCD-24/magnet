import { useState } from 'react';
import type { License } from '../apiTypes';
import { SettingsPage, SettingsSection } from '../settings/SettingsPage';
import { settingsHref } from '../settings/useSettingsRoute';
import { GetKey, KeySection, UsageReporting } from './GetKey';
import type { LicenseApi } from './licenseApi';
import { LicenseDetails } from './LicenseDetails';
import { LicenseStatus } from './LicenseStatus';
import { offersKeySection } from './licenseModel';

/** Props of LicensePage. */
export interface LicensePageProps {
  /** From GET /v1/me; null when the server does not report license status. */
  license: License | null;
  /** The time in epoch milliseconds (tests); defaults to the clock. */
  now?: number;
  /** Saves a key; without it the page has no paste field. */
  api?: LicenseApi | undefined;
  /** A key was saved: reload the session so the page shows the new state. */
  onChanged?: (() => void) | undefined;
  /** The server rejected the token. */
  onUnauthorized?: (() => void) | undefined;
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
 * a key, the field to save it and a note on usage reporting. The key is saved on the server, which
 * checks it; MAGNET_LICENSE_KEY, when set, wins and the field is not shown. A missing license
 * shows that the server does not report it.
 * @param props - the license from the session, the client and the handlers.
 * @returns the page.
 */
export function LicensePage({ license, now, api, onChanged, onUnauthorized }: LicensePageProps) {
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
          <KeySection
            license={license}
            api={api}
            onSaved={() => onChanged?.()}
            onUnauthorized={onUnauthorized}
          />
        </>
      )}
      <UsageReporting />
    </SettingsPage>
  );
}
