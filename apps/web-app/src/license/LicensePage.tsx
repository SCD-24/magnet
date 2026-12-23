import type { License } from '../apiTypes';
import { SettingsPage, SettingsSection } from '../settings/SettingsPage';
import { settingsHref } from '../settings/useSettingsRoute';
import { GetKey, KeySection, UsageReporting } from './GetKey';
import type { LicenseApi } from './licenseApi';
import { LicenseDetails } from './LicenseDetails';
import { LicenseStatus } from './LicenseStatus';
import { offersKeySection } from './licenseModel';

export interface LicensePageProps {
  license: License | null;
  api?: LicenseApi | undefined;
  onChanged?: (() => void) | undefined;
  onUnauthorized?: (() => void) | undefined;
}

const TITLE = 'License';
const DESCRIPTION = 'Whether this server is registered, and how to register it.';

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

export function LicensePage({ license, api, onChanged, onUnauthorized }: LicensePageProps) {
  const actions =
    onChanged && license !== null ? (
      <button type="button" className="button button-sm" onClick={onChanged}>
        Refresh status
      </button>
    ) : undefined;
  return (
    <SettingsPage title={TITLE} description={DESCRIPTION} actions={actions}>
      {license === null ? (
        <NotReported />
      ) : (
        <>
          <LicenseStatus license={license} />
          <LicenseDetails license={license} />
          {offersKeySection(license) && <GetKey license={license} />}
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
