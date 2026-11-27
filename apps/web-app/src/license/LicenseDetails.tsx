import type { ReactNode } from 'react';
import type { License } from '../apiTypes';
import { SettingsSection } from '../settings/SettingsPage';
import { CopyButton } from './CopyButton';
import { formatDate, planLabel } from './licenseModel';

/** One row of the details list. */
interface Row {
  label: string;
  value: ReactNode;
}

/** A date as `<time>`; undefined when the server gave none or an invalid one. */
function dateNode(iso: string | undefined): ReactNode {
  const text = formatDate(iso);
  return text === undefined ? undefined : <time dateTime={iso}>{text}</time>;
}

function dateRow(license: License): Row | undefined {
  const { state } = license;
  if (state === 'trial') return { label: 'Register by', value: dateNode(license.trialEndsAt) };
  const label = state === 'valid' ? 'Valid until' : 'Expired on';
  return { label, value: dateNode(license.expiresAt) };
}

function sourceLabel(source: string | undefined): string | undefined {
  if (source === undefined || source === 'none') return undefined;
  if (source === 'environment') return 'Server environment';
  return source === 'settings' ? 'Saved in Settings' : source;
}

function idValue(id: string | undefined): ReactNode {
  if (id === undefined) return undefined;
  return (
    <span className="license-id">
      <code>{id}</code>
      <CopyButton text={id} label="Copy instance ID" />
    </span>
  );
}

/** The rows that have a value, in reading order; a missing value drops its row. */
function detailRows(license: License): Row[] {
  const accounts = license.maxAccounts === undefined ? undefined : `Up to ${license.maxAccounts}`;
  const rows: Array<Row | undefined> = [
    { label: 'Holder', value: license.holder },
    { label: 'Plan', value: planLabel(license.tier) },
    dateRow(license),
    { label: 'Licensed accounts', value: accounts },
    { label: 'Key ID', value: license.keyId && <code>{license.keyId}</code> },
    { label: 'Key source', value: sourceLabel(license.keySource) },
    { label: 'Instance ID', value: idValue(license.instanceId) },
  ];
  return rows.filter((row): row is Row => row !== undefined && Boolean(row.value));
}

/**
 * The details of the license as a definition list. Rows with no value are left out, and the whole
 * section is left out when none is left.
 * @param props - the license.
 * @returns the section, or null.
 */
export function LicenseDetails({ license }: { license: License }) {
  const rows = detailRows(license);
  if (rows.length === 0) return null;
  return (
    <SettingsSection title="Details" headingId="license-details">
      <dl className="license-details">
        {rows.map((row) => (
          <div key={row.label} className="license-details-row">
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </SettingsSection>
  );
}
