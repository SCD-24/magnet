import type { License, LicenseState } from '../apiTypes';
import {
  KEY_REASON_PHRASE,
  formatDate,
  isNewKey,
  keyProblem,
  previousLeaseText,
} from './licenseModel';

/** What the license notice says and offers for one viewer. */
export interface LicenseNoticeContent {
  text: string;
  /** The label of the link to the License page; none for people who cannot open it. */
  action?: string;
}

const LIMITED = ' This server is limited to 1 account.';

/** "Your Magnet license expired on 3 Nov." with the date left out when it is not known. */
function expiredText(expiresAt: string | undefined): string {
  const date = formatDate(expiresAt);
  return date === undefined
    ? 'Your Magnet license has expired.'
    : `Your Magnet license expired on ${date}.`;
}

/** What is wrong with the key in use while an earlier lease counts; null when nothing is. */
function keyProblemText(license: License): string | null {
  const problem = keyProblem(license);
  if (problem === undefined) return null;
  const key = isNewKey(license) ? 'new license key' : 'license key';
  const what =
    problem === 'no_key'
      ? 'This Magnet server has no license key.'
      : problem === 'not_accepted'
        ? `The license server hasn't accepted this Magnet server's ${key} yet.`
        : `This Magnet server's ${key} ${KEY_REASON_PHRASE[problem]}.`;
  return `${what} ${previousLeaseText(license.expiresAt)}`;
}

function adminNotice(license: License): LicenseNoticeContent | null {
  switch (license.state) {
    case 'active': {
      const text = keyProblemText(license);
      return text === null ? null : { text, action: 'Check license' };
    }
    case 'unregistered':
      return {
        text: "This Magnet server isn't registered. It is limited to 1 account.",
        action: 'Register',
      };
    case 'expired':
      return { text: expiredText(license.expiresAt) + LIMITED, action: 'Renew' };
    case 'revoked':
      return {
        text: "This Magnet server's license key was revoked." + LIMITED,
        action: 'Check license',
      };
    default:
      return {
        text: "This Magnet server's license key isn't valid." + LIMITED,
        action: 'Check license',
      };
  }
}

const MEMBER_TEXT: Readonly<Record<Exclude<LicenseState, 'active'>, string>> = {
  unregistered:
    "This Magnet server isn't registered. An administrator can register it in Settings.",
  expired: "This Magnet server's license has expired. An administrator can renew it in Settings.",
  revoked: "This Magnet server's license key was revoked. An administrator can fix it in Settings.",
  invalid: "This Magnet server's license key isn't valid. An administrator can fix it in Settings.",
};

/**
 * Decides the license notice from the license in the session: text, and for an administrator one
 * link. Members have no link, because they cannot open the License page.
 * @param license - the license from the session; null when the server does not report one.
 * @param isAdmin - whether the viewer is an administrator.
 * @returns the notice, or null when nothing should show.
 */
export function licenseNoticeFor(
  license: License | null,
  isAdmin: boolean,
): LicenseNoticeContent | null {
  if (license === null) return null;
  if (isAdmin) return adminNotice(license);
  return license.state === 'active' ? null : { text: MEMBER_TEXT[license.state] };
}
