import type { License } from '../apiTypes';
import { formatDate } from './licenseModel';

const MS_PER_DAY = 86400000;

/** What the license notice says and offers for one viewer. */
export interface LicenseNoticeContent {
  text: string;
  /** The label of the link to the License page; none for people who cannot open it. */
  action?: string;
  /** Dismissible notices stay hidden for the browser session. */
  dismissible: boolean;
}

function utcDay(time: number): number {
  return Math.floor(time / MS_PER_DAY);
}

/** "12 days left", "1 day left" or "Ends today"; "Evaluation license." when the date is unknown. */
function evaluationText(expiresAt: string | undefined, now: number): string {
  const ends = expiresAt === undefined ? Number.NaN : new Date(expiresAt).getTime();
  if (Number.isNaN(ends)) return 'Evaluation license.';
  const days = utcDay(ends) - utcDay(now);
  if (days <= 0) return 'Evaluation license: ends today.';
  return `Evaluation license: ${days === 1 ? '1 day' : `${String(days)} days`} left.`;
}

/** "Your Magnet license expired on 3 Nov." with the date left out when it is not known. */
function expiredText(expiresAt: string | undefined): string {
  const date = formatDate(expiresAt);
  return date === undefined
    ? 'Your Magnet license has expired.'
    : `Your Magnet license expired on ${date}.`;
}

const STILL_WORKS = ' Everything still works.';

function graceText(license: License): string {
  const renew = formatDate(license.graceEndsAt);
  const rest = renew === undefined ? '' : ` Renew it by ${renew}.`;
  return `${expiredText(license.expiresAt)} Everything still works.${rest}`;
}

function notice(text: string, action: string, dismissible: boolean): LicenseNoticeContent {
  return { text, action, dismissible };
}

function validNotice(license: License, now: number): LicenseNoticeContent | null {
  if (license.tier !== 'evaluation') return null;
  return notice(evaluationText(license.expiresAt, now), 'License', true);
}

function adminNotice(license: License, now: number): LicenseNoticeContent | null {
  switch (license.state) {
    case 'trial':
      return notice("This Magnet server isn't registered yet.", 'Register', true);
    case 'unregistered':
      return notice("This Magnet server isn't registered." + STILL_WORKS, 'Register', false);
    case 'valid':
      return validNotice(license, now);
    case 'grace':
      return notice(graceText(license), 'Renew', true);
    case 'expired':
      return notice(expiredText(license.expiresAt) + STILL_WORKS, 'Renew', false);
    default:
      return notice(
        "This Magnet server's license key isn't valid." + STILL_WORKS,
        'Check license',
        false,
      );
  }
}

function memberNotice(license: License): LicenseNoticeContent | null {
  switch (license.state) {
    case 'unregistered':
      return {
        text: "This Magnet server isn't registered. An administrator can register it in Settings.",
        dismissible: false,
      };
    case 'expired':
      return {
        text: "This Magnet server's license has expired. An administrator can renew it in Settings.",
        dismissible: false,
      };
    case 'invalid':
      return {
        text: "This Magnet server's license key isn't valid. An administrator can fix it in Settings.",
        dismissible: false,
      };
    default:
      return null;
  }
}

/**
 * Decides the license notice from the license in the session. Nothing is ever blocked: the notice
 * is text and one link. Non-admins only see the states that last past the trial and have no
 * link, because they cannot open the License page.
 * @param license - the license from the session; null when the server does not report one.
 * @param isAdmin - whether the viewer is an administrator.
 * @param now - the time in epoch milliseconds.
 * @returns the notice, or null when nothing should show.
 */
export function licenseNoticeFor(
  license: License | null,
  isAdmin: boolean,
  now: number,
): LicenseNoticeContent | null {
  if (license === null) return null;
  return isAdmin ? adminNotice(license, now) : memberNotice(license);
}
