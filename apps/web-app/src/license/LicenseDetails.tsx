import type { ReactNode } from 'react';
import type { License } from '../apiTypes';
import { SettingsSection } from '../settings/SettingsPage';
import { CopyButton } from './CopyButton';
import { formatDate } from './licenseModel';

interface Row {
  label: string;
  value: ReactNode;
}

function dateNode(iso: string | undefined): ReactNode {
  const text = formatDate(iso);
  return text === undefined ? undefined : <time dateTime={iso}>{text}</time>;
}

function dateRow({ state, expiresAt }: License): Row {
  const label = state === 'active' ? 'Lease expires' : 'Expired on';
  return { label, value: dateNode(expiresAt) };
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

function detailRows(license: License): Row[] {
  const accounts = license.maxAccounts === undefined ? undefined : `Up to ${license.maxAccounts}`;
  const rows: Array<Row | undefined> = [
    { label: 'Tier', value: license.tier },
    dateRow(license),
    { label: 'Account limit', value: accounts },
    { label: 'Key ID', value: license.keyId && <code>{license.keyId}</code> },
    { label: 'Key source', value: sourceLabel(license.keySource) },
    { label: 'Instance ID', value: idValue(license.instanceId) },
  ];
  return rows.filter((row): row is Row => row !== undefined && Boolean(row.value));
}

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
