import { useState } from 'react';
import type { License } from '../apiTypes';
import { SettingsSection } from '../settings/SettingsPage';
import { CopyButton } from './CopyButton';
import { LicenseKeyForm } from './LicenseKeyForm';
import type { LicenseApi } from './licenseApi';
import {
  KEY_SNIPPET,
  KEY_VARIABLE,
  SERVER_VARIABLE,
  actionLabel,
  KEY_REASON_PHRASE,
  awaitsLease,
  keyOrigin,
  keyProblem,
  previousLeaseText,
  registerHref,
  type KeyOrigin,
} from './licenseModel';

/** The two steps for giving the server the key it gets back. */
function Steps() {
  return (
    <ol className="settings-help license-steps">
      <li>
        Set <code>{KEY_VARIABLE}</code> in the deploy settings:
        <pre className="license-snippet">{KEY_SNIPPET}</pre>
        <CopyButton text={KEY_SNIPPET} label="Copy example" />
      </li>
      <li>
        Docker Compose: add it to <code>.env</code>, then run <code>docker compose up -d</code>.
        Kubernetes: write the key to Vault at <code>magnet/platform-api/license</code>, key{' '}
        <code>license_key</code>, then restart platform-api. Do not put it in your Helm values.
      </li>
    </ol>
  );
}

/** Why there is no register link: no license server is set, or its address is not http(s). */
function NoServer({ address }: { address: string | undefined }) {
  return (
    <p className="license-warning">
      {address === undefined ? (
        'No license server is set.'
      ) : (
        <>
          The license server address <code>{address}</code> is not a web address.
        </>
      )}{' '}
      Set <code>{SERVER_VARIABLE}</code> in the deploy settings to its https address, then restart
      platform-api. Once set, this server sends the license key and its instance ID to that server
      about every 24 hours, and the license server sees this server&apos;s IP address. Publish your
      privacy notice first: it must name the key, the instance ID, the IP address and the daily
      call.
    </p>
  );
}

/** The link to the license server's register page, or why there is none. */
function Register({ license }: { license: License }) {
  const href = registerHref(license.licenseServerUrl);
  if (href === undefined) return <NoServer address={license.licenseServerUrl} />;
  return (
    <p>
      <a className="button button-primary" href={href}>
        {actionLabel(license.state)}
        <span className="license-hint"> (on the license server)</span>
      </a>
    </p>
  );
}

/**
 * The Get or renew a key section: the register link of the license server, and how to give this
 * server the key it gets there (the License key section, or deploy config).
 * @param props - the license.
 * @returns the section.
 */
export function GetKey({ license }: { license: License }) {
  return (
    <SettingsSection title="Get or renew a key" headingId="license-get-key">
      <Register license={license} />
      <p>When you have the key, paste it under License key below, or give it to the server:</p>
      <Steps />
    </SettingsSection>
  );
}

/** Props of KeySection. */
interface KeySectionProps {
  license: License;
  /** Saves a key; undefined for anyone who may not. */
  api: LicenseApi | undefined;
  onSaved: () => void;
  onUnauthorized?: (() => void) | undefined;
}

/** What the section says about the key in use, above the field. */
function KeyNote({ origin }: { origin: KeyOrigin }) {
  if (origin === 'environment') {
    return (
      <p>
        This server&apos;s key is set in its deploy settings (<code>{KEY_VARIABLE}</code>). To
        change it, change that setting and restart.
      </p>
    );
  }
  return origin === 'settings' ? (
    <p>A key is saved in Settings. Paste a new one to replace it.</p>
  ) : null;
}

/** What to say after a save while the lease of an earlier key still counts; null otherwise. */
function savedOverLeaseText(license: License): string | null {
  const problem = keyProblem(license);
  if (problem === undefined || problem === 'no_key') return null;
  const until = previousLeaseText(license.expiresAt);
  if (problem !== 'not_accepted') {
    const why = KEY_REASON_PHRASE[problem];
    return `License key saved, but the license server rejected it: the key ${why}. ${until}`;
  }
  return license.lastRenewalOk === false
    ? `License key saved, but the license server could not be reached. ${until}`
    : `License key saved. The license server has not accepted it yet. ${until}`;
}

/** What to say after a save, from the license the server answered with. */
function savedText(license: License | null): string {
  if (license === null) return 'License key saved.';
  if (license.state === 'invalid' || license.state === 'revoked') {
    return 'License key saved, but it is not valid. See Status above.';
  }
  if (awaitsLease(license)) {
    return 'License key saved, but the license server could not be reached. This server is not registered yet.';
  }
  return savedOverLeaseText(license) ?? 'License key saved.';
}

/**
 * The License key section: the paste field when the key can be saved here, otherwise where it is
 * set. The key itself is never shown. A key set in the deploy settings always wins, so then there
 * is no field. The "saved" line is a polite live region that is in the page before it has text.
 * @param props - the license, the client and the handlers.
 * @returns the section, or null when the server cannot save a key (an older server).
 */
export function KeySection(props: KeySectionProps) {
  const { license, api } = props;
  const origin = keyOrigin(license);
  const [saved, setSaved] = useState('');
  if (origin === 'unknown' || (origin !== 'environment' && api === undefined)) return null;
  const onSaved = (answer: License | null): void => {
    setSaved(savedText(answer));
    props.onSaved();
  };
  return (
    <SettingsSection title="License key" headingId="license-key">
      <KeyNote origin={origin} />
      {origin !== 'environment' && api !== undefined && (
        <LicenseKeyForm api={api} onUnauthorized={props.onUnauthorized} onSaved={onSaved} />
      )}
      <p role="status" className="settings-help">
        {saved}
      </p>
    </SettingsSection>
  );
}

/**
 * Usage reporting, a static notice in this version (decision 5: early registrants are told).
 * @returns the section.
 */
export function UsageReporting() {
  return (
    <SettingsSection title="Usage reporting" headingId="license-usage">
      <p className="settings-help">
        Not active in this version. A later version will send a daily count of accounts from
        registered servers. You will see exactly what is sent on this page before that starts. See
        COMMERCIAL.md.
      </p>
    </SettingsSection>
  );
}
