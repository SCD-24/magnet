/** Default allowed Bot Framework service URL hosts (`*.x` matches any subdomain of x). */
export const DEFAULT_SERVICE_URL_HOSTS: readonly string[] = [
  'smba.trafficmanager.net',
  '*.botframework.com',
  '*.trafficmanager.net',
];

/**
 * Whether a Teams activity serviceUrl is https and its host is allow-listed.
 * @param raw - the serviceUrl.
 * @param hosts - allowed hosts or `*.suffix` patterns.
 */
export function isAllowedServiceUrl(raw: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '')
    return false;
  const host = url.hostname.toLowerCase();
  return hosts.some((p) =>
    p.startsWith('*.') ? host.endsWith(p.slice(1).toLowerCase()) : host === p.toLowerCase(),
  );
}

const URL_ORIGIN = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)(.*)$/i;

const PATH_SUFFIX = /^([^?#]*?)\/*([?#].*)?$/;

function normaliseServiceUrl(value: string): string {
  const match = URL_ORIGIN.exec(value);
  if (match === null) return value.replace(/\/+$/, '');
  const [, origin = '', rest = ''] = match;
  const parts = PATH_SUFFIX.exec(rest);
  const [, path = rest, suffix = ''] = parts ?? [];
  return origin.toLowerCase() + path + suffix;
}

/**
 * Compare two service URLs: scheme and host case-insensitive, path case-sensitive, trailing slash ignored.
 * @param a - first URL.
 * @param b - second URL.
 */
export function sameServiceUrl(a: string, b: string): boolean {
  return normaliseServiceUrl(a) === normaliseServiceUrl(b);
}
