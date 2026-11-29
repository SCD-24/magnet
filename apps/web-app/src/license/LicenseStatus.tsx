import type { ReactNode } from 'react';
import type { License, LicenseInvalidReason } from '../apiTypes';
import { SettingsSection } from '../settings/SettingsPage';
import {
  SERVER_VARIABLE,
  awaitsLease,
  badgeLabel,
  formatDate,
  isNewKey,
  keyProblem,
  type KeyProblem,
} from './licenseModel';

/** A date in bold inside a sentence; "an unknown date" when the server gave none. */
function When({ iso }: { iso: string | undefined }) {
  const text = formatDate(iso);
  if (text === undefined) return <>an unknown date</>;
  return (
    <strong>
      <time dateTime={iso}>{text}</time>
    </strong>
  );
}

function Active({ license }: { license: License }) {
  const { tier, maxAccounts, expiresAt } = license;
  const problem = keyProblem(license);
  if (problem !== undefined) return <KeyNotInUse license={license} problem={problem} />;
  return (
    <>
      {tier === undefined ? 'The license is active' : `Tier ${tier}`}
      {maxAccounts === undefined ? null : (
        <>
          , up to <strong>{maxAccounts}</strong> {maxAccounts === 1 ? 'account' : 'accounts'}
        </>
      )}
      . The lease expires on <When iso={expiresAt} /> and is renewed every 24 hours.
    </>
  );
}

const LIMITED = 'This server is limited to 1 account (only the admin).';

/** One sentence per reason: what is wrong, and what to do. */
const REASON_TEXT: Readonly<Record<LicenseInvalidReason, ReactNode>> = {
  malformed_key:
    'The key is not a Magnet license key. Copy the whole key from the license server and give it to this server again.',
  unknown_key: (
    <>
      The license server does not know this key. Check <code>{SERVER_VARIABLE}</code>, or make a new
      key there and give it to this server.
    </>
  ),
  bound_elsewhere:
    'The key is already in use by another server. Make a new key for this server on the license server.',
  clock_rollback:
    "This server's clock went back by more than 5 minutes since the last license check. Set the correct time on this server, for example with time synchronisation. The license is checked again at the next renewal.",
};

/** The first sentence about a key the counting lease was not issued for. */
function problemLead(license: License, problem: KeyProblem): ReactNode {
  const key = isNewKey(license) ? 'new license key' : 'license key';
  if (problem === 'no_key') return 'No license key is set.';
  if (problem === 'not_accepted') return 'The license server has not accepted the new key yet.';
  const verb =
    problem === 'unknown_key' || problem === 'bound_elsewhere' ? 'was rejected' : "can't be used";
  return (
    <>
      The {key} {verb}. {REASON_TEXT[problem]}
    </>
  );
}

/** An active lease of an earlier key: what is wrong with the key in use, and until when it counts. */
function KeyNotInUse({ license, problem }: { license: License; problem: KeyProblem }) {
  return (
    <>
      {problemLead(license, problem)} The previous lease counts only until{' '}
      <When iso={license.expiresAt} />; after that, this server is limited to 1 account (only the
      admin).
    </>
  );
}

const UNKNOWN_REASON =
  'The key could not be checked. Make a new key on the license server and give it to this server.';

function Sentence({ license }: { license: License }): ReactNode {
  switch (license.state) {
    case 'unregistered':
      return `This server is not registered. ${LIMITED}`;
    case 'active':
      return <Active license={license} />;
    case 'expired':
      return (
        <>
          The lease expired on <When iso={license.expiresAt} />. {LIMITED} Make sure this server can
          reach the license server, so it can renew the lease.
        </>
      );
    case 'revoked':
      return `The license key was revoked. ${LIMITED} Make a new key on the license server and give it to this server.`;
    default:
      return (
        <>
          {license.reason ? REASON_TEXT[license.reason] : UNKNOWN_REASON} {LIMITED}
        </>
      );
  }
}

/** The warning after a failed lease request; nothing when it does not apply. */
function ReachWarning({ license }: { license: License }) {
  // A rejection is an answer, not a failure to reach the server.
  const problem = keyProblem(license);
  const reached = problem !== undefined && problem !== 'not_accepted';
  const stillValid = license.state === 'active' && license.lastRenewalOk === false && !reached;
  if (!stillValid && !awaitsLease(license)) return null;
  return (
    <p className="license-warning">
      <strong>Warning:</strong>{' '}
      {stillValid ? (
        <>
          Can&apos;t reach the license server. The lease is still valid until{' '}
          <When iso={license.expiresAt} />.
        </>
      ) : (
        'The last request to the license server failed. Check that this server can reach it.'
      )}
    </p>
  );
}

/**
 * The Status section: a text badge, one sentence and, after a failed lease request, a warning.
 * The badge and the warning always have words.
 * @param props - the license.
 * @returns the section.
 */
export function LicenseStatus({ license }: { license: License }) {
  return (
    <SettingsSection title="Status" headingId="license-status">
      <p className="license-status">
        <span className={`license-badge license-badge-${license.state}`}>
          {badgeLabel(license.state)}
        </span>
      </p>
      <p className="license-sentence">
        <Sentence license={license} />
      </p>
      <ReachWarning license={license} />
    </SettingsSection>
  );
}
