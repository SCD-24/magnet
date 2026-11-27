import type { ReactNode } from 'react';
import type { License } from '../apiTypes';
import { SettingsSection } from '../settings/SettingsPage';
import { badgeLabel, formatDate } from './licenseModel';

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

/** "Licensed to Acme Ltd. " or nothing when the key has no holder. */
function Holder({ license }: { license: License }) {
  if (license.holder === undefined) return null;
  return (
    <>
      Licensed to <strong className="license-holder">{license.holder}</strong>.{' '}
    </>
  );
}

function ValidSentence({ license }: { license: License }) {
  const { tier, maxAccounts, expiresAt } = license;
  if (tier === 'evaluation') {
    return (
      <>
        <Holder license={license} />
        The evaluation ends on <When iso={expiresAt} />. For use in a company above the size line, a
        paid license is needed.
      </>
    );
  }
  const accounts = tier === 'paid' && maxAccounts !== undefined;
  return (
    <>
      <Holder license={license} />
      {tier === 'free' ? 'Free license, valid' : 'Valid'} until <When iso={expiresAt} />
      {accounts ? (
        <>
          , up to <strong>{maxAccounts}</strong> accounts
        </>
      ) : null}
      .
    </>
  );
}

function Trial({ license }: { license: License }) {
  return (
    <>
      Registration is due by <When iso={license.trialEndsAt} />. After that, everyone who uses this
      server sees a notice. Nothing stops working.
    </>
  );
}

function Grace({ license }: { license: License }) {
  return (
    <>
      Expired on <When iso={license.expiresAt} />. Everything still works. Renew by{' '}
      <When iso={license.graceEndsAt} />. After that, everyone sees a notice.
    </>
  );
}

function Expired({ license }: { license: License }) {
  return (
    <>
      Expired on <When iso={license.expiresAt} />. Everyone sees a notice until you add a new key.
      Nothing is blocked.
    </>
  );
}

function Invalid() {
  return (
    <>
      The key in <code>MAGNET_LICENSE_KEY</code> could not be checked. Make sure all of it was
      copied, or ask for a new key. Nothing is blocked.
    </>
  );
}

function Unregistered() {
  return (
    <>
      This server is not registered. Everyone who uses it sees a notice until you add a key. Nothing
      is blocked.
    </>
  );
}

function Sentence({ license }: { license: License }): ReactNode {
  switch (license.state) {
    case 'trial':
      return <Trial license={license} />;
    case 'unregistered':
      return <Unregistered />;
    case 'valid':
      return <ValidSentence license={license} />;
    case 'grace':
      return <Grace license={license} />;
    case 'expired':
      return <Expired license={license} />;
    default:
      return <Invalid />;
  }
}

/**
 * The Status section: a text badge, then one sentence. The badge always has words.
 * @param props - the license.
 * @returns the section.
 */
export function LicenseStatus({ license }: { license: License }) {
  return (
    <SettingsSection title="Status" headingId="license-status">
      <p className="license-status">
        <span className={`license-badge license-badge-${license.state}`}>
          {badgeLabel(license)}
        </span>
      </p>
      <p className="license-sentence">
        <Sentence license={license} />
      </p>
    </SettingsSection>
  );
}
