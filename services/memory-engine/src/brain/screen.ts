export interface ScreenCandidate {
  readonly names: readonly string[];
}

export type ScreenResult =
  { readonly ok: true } | { readonly ok: false; readonly rejected: string };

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

export function screen(candidate: ScreenCandidate): ScreenResult {
  for (const name of candidate.names) {
    if (DENIED.has(normalize(name))) return { ok: false, rejected: name };
  }
  return { ok: true };
}
