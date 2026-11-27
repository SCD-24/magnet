import type { License } from '../apiTypes';
import { SettingsSection } from '../settings/SettingsPage';
import { CopyButton } from './CopyButton';
import { KEY_SNIPPET, KEY_VARIABLE, actionLabel, registrationHref } from './licenseModel';

/** The two steps for giving the server the key it gets back. */
function Steps() {
  return (
    <ol className="settings-help license-steps">
      <li>
        Set <code>{KEY_VARIABLE}</code> to the key:
        <pre className="license-snippet">{KEY_SNIPPET}</pre>
        <CopyButton text={KEY_SNIPPET} label="Copy example" />
      </li>
      <li>
        Docker Compose: add it to <code>.env</code>, then run <code>docker compose up -d</code>.
        Kubernetes: set <code>services.platform-api.env.{KEY_VARIABLE}</code> in your Helm values,
        then upgrade the release.
      </li>
    </ol>
  );
}

/**
 * The Get or renew a key section: the registration link, which sends the instance ID and nothing
 * else, and how to give the server the key it gets back (deploy config only in this version).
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
      <p>When you get the key:</p>
      <Steps />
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
