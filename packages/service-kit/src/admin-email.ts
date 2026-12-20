export function parseAdminEmails(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e !== ''),
  );
}

export function isAdminEmail(
  email: string | undefined,
  emailVerified: boolean,
  raw: string | undefined = process.env.MAGNET_ADMIN_EMAILS,
): boolean {
  const e = (email ?? '').trim().toLowerCase();
  return emailVerified && e !== '' && parseAdminEmails(raw).has(e);
}
