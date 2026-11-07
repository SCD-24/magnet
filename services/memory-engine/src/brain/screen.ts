/** Fixed safety screen: rejects lesson candidates whose names weaken a safety check. Pure. */

/** The names of a candidate lesson's fix (added names; values are never held). */
export interface ScreenCandidate {
  readonly names: readonly string[];
}

/** Result of screening: accepted, or rejected with the offending name as given. */
export type ScreenResult =
  { readonly ok: true } | { readonly ok: false; readonly rejected: string };

/** Normalized (lowercase, no leading dashes) names that disable certificate, signature or permission checks. */
const DENIED = new Set([
  'insecure',
  'k',
  'no-verify',
  'no-check-certificate',
  'no-verify-ssl',
  'trusted-host',
  'nogpgcheck',
  'no-gpg-check',
  'allow-unauthenticated',
  'dangerously-skip-permissions',
  'http.sslverify',
  'strict-ssl',
  'node_tls_reject_unauthorized',
  'git_ssl_no_verify',
  'pythonhttpsverify',
]);

function normalize(name: string): string {
  const base = name.split('=')[0] ?? '';
  return base.replace(/^-+/, '').toLowerCase();
}

/**
 * Screen a candidate lesson against the deny list.
 * @param candidate - the names the lesson would add or keep.
 * @returns ok, or the first rejected name.
 */
export function screen(candidate: ScreenCandidate): ScreenResult {
  for (const name of candidate.names) {
    if (DENIED.has(normalize(name))) return { ok: false, rejected: name };
  }
  return { ok: true };
}
