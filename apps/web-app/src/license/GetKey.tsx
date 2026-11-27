import { useState } from 'react';
import type { License } from '../apiTypes';
import { SettingsSection } from '../settings/SettingsPage';
import { CopyButton } from './CopyButton';
import { LicenseKeyForm } from './LicenseKeyForm';
import type { LicenseApi } from './licenseApi';
import {
  KEY_SNIPPET,
  KEY_VARIABLE,
  actionLabel,
  keyOrigin,
  registrationHref,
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

/**
 * The Get or renew a key section: the registration link, which sends the instance ID and nothing
 * else, and how to give the server the key it gets back (the License key section, or deploy config).
 * @param props - the license.
 * @returns the section.
 */
export function GetKey({ license }: { license: License }) {
  return (
    <SettingsSection title="Get or renew a key" headingId="license-get-key">
      <p>
        <a className="button button-primary" href={registrationHref(license.instanceId)}>
          {actionLabel(license.state)}
          <span className="license-hint"> (opens your email app)</span>
        </a>
      </p>
      <p className="settings-help">
        The link puts your instance ID in the email. It does not send anything else from this
        server.
      </p>
      <p>When you get the key, paste it under License key below, or give it to the server:</p>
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
  const [saved, setSaved] = useState(false);
  if (origin === 'unknown' || (origin !== 'environment' && api === undefined)) return null;
  const onSaved = (): void => {
    setSaved(true);
    props.onSaved();
  };
  return (
    <SettingsSection title="License key" headingId="license-key">
      <KeyNote origin={origin} />
      {origin !== 'environment' && api !== undefined && (
        <LicenseKeyForm api={api} onUnauthorized={props.onUnauthorized} onSaved={onSaved} />
      )}
      <p role="status" className="settings-help">
        {saved ? 'License key saved.' : ''}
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
