/**
 * Parse MAGNET_ADMIN_EMAILS (comma-separated) into a trimmed, lowercased set. Unset or empty
 * yields no admins (fail closed).
 * @param raw - env value.
 * @returns the admin email set.
 */
export function parseAdminEmails(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e !== ''),
  );
}

/**
 * Whether an identity is an admin: a verified email that is in MAGNET_ADMIN_EMAILS
 * (case-insensitive). The env is read on every call and nothing is stored, so removing an address
 * revokes admin at once. An unverified email never matches.
 * @param email - the token email claim.
 * @param emailVerified - whether the identity provider verified it.
 * @param raw - the list; defaults to the current MAGNET_ADMIN_EMAILS.
 * @returns true for an admin.
 */
export function isAdminEmail(
  email: string | undefined,
  emailVerified: boolean,
  raw: string | undefined = process.env.MAGNET_ADMIN_EMAILS,
): boolean {
  const e = (email ?? '').trim().toLowerCase();
  return emailVerified && e !== '' && parseAdminEmails(raw).has(e);
}
