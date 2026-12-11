/**
 * Validation of the provider base URLs the gateway sends users' api keys to.
 *
 * Every provider base URL is operator configuration, but a wrong or tampered value would send a
 * user's key to the wrong place (another host, or an internal service reachable from the
 * gateway). By default a base URL must therefore be an `https` URL with no credentials, query or
 * fragment whose host is a public DNS name or public IPv4 address, and the Gemini compat URL is
 * further pinned to Google's host. `ALLOW_CUSTOM_PROVIDER_BASE_URLS=true` is the explicit
 * operator override for a gateway, proxy or stub on a private, loopback or internal host.
 *
 * This is a check of the URL text only. It cannot see what a DNS name resolves to, so it does not
 * stop a public name that points at a private address; use egress controls for that.
 */

/** Host suffixes (and exact names) that are never public DNS names. */
const NON_PUBLIC_SUFFIXES: readonly string[] = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'home.arpa',
  'svc',
];

/** What a URL host is, for the purposes of the base URL rule. */
type HostKind = 'public' | 'nonpublic' | 'ipv6';

/** Rule a base URL is checked against. */
export interface BaseUrlRule {
  /** The only host the URL may have (and no explicit port); unset allows any public host. */
  pinnedHost?: string;
  /**
   * The operator override: allow private, loopback and internal hosts and other hosts. When
   * `pinnedHost` is set the pin holds; only a loopback host (a stub) may differ from it.
   */
  allowCustom: boolean;
}

function parse(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/** IPv4 ranges that are not routable public unicast addresses, as CIDR strings. */
const NON_PUBLIC_V4: readonly string[] = [
  '0.0.0.0/8', // "this network"
  '10.0.0.0/8',
  '100.64.0.0/10', // carrier-grade NAT
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local, cloud metadata
  '172.16.0.0/12',
  '192.0.0.0/24', // IETF protocol assignments
  '192.0.2.0/24', // documentation
  '192.168.0.0/16',
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // documentation
  '203.0.113.0/24', // documentation
  '224.0.0.0/3', // multicast, reserved, broadcast
];

const BITS_PER_OCTET = 8;
const V4_BITS = 32;
const BASE_TWO = 2;

/** A dotted IPv4 address as an unsigned 32-bit number (the URL parser already normalised it). */
function v4Number(addr: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (m === null) return undefined;
  return m.slice(1).reduce((n, octet) => n * (1 << BITS_PER_OCTET) + Number(octet), 0);
}

function inCidr(ip: number, cidr: string): boolean {
  const [base = '', len = ''] = cidr.split('/');
  const size = BASE_TWO ** (V4_BITS - Number(len));
  return Math.floor(ip / size) === Math.floor((v4Number(base) ?? 0) / size);
}

function isNonPublicName(host: string): boolean {
  if (!host.includes('.')) return true; // a single label is a local or cluster name
  return NON_PUBLIC_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

function classify(host: string): HostKind {
  if (host.startsWith('[')) return 'ipv6';
  const v4 = v4Number(host);
  if (v4 !== undefined) return NON_PUBLIC_V4.some((c) => inCidr(v4, c)) ? 'nonpublic' : 'public';
  return isNonPublicName(host) ? 'nonpublic' : 'public';
}

/** Hosts a development or test stub may use in place of a pinned host (the key stays local). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Lower-case host without a trailing root dot (`localhost.` is still localhost). */
const hostOf = (url: URL): string => url.hostname.toLowerCase().replace(/\.$/, '');

/**
 * Whether a provider base URL may be used.
 *
 * Without the override: `https` only; no credentials, query or fragment; the host is a public DNS
 * name or public IPv4 address (so not `localhost`, a private, loopback, link-local, carrier-NAT
 * or reserved address, a single-label or `.internal`/`.local`/`.svc` name, or any IPv6 literal);
 * and, when `pinnedHost` is set, exactly that host with no explicit port.
 *
 * With the override: any host, but still no credentials, query or fragment, and `http` only for
 * a loopback, private or internal host (a key never goes in clear to a public host). A URL with a
 * `pinnedHost` stays pinned under the override: only that host over https, or a loopback stub.
 * @param raw - the configured base URL.
 * @param rule - the pin and the override flag.
 * @returns true when acceptable.
 */
export function isAcceptableBaseUrl(raw: string, rule: BaseUrlRule): boolean {
  const url = parse(raw);
  if (url === undefined) return false;
  const bare = url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  if (!bare || (url.protocol !== 'https:' && url.protocol !== 'http:')) return false;
  const host = hostOf(url);
  const kind = classify(host);
  if (rule.allowCustom && rule.pinnedHost !== undefined) {
    // A pinned URL (Gemini) keeps its host pin under the override; only a loopback stub may differ.
    if (LOOPBACK_HOSTS.has(host)) return true;
    return url.protocol === 'https:' && url.hostname === rule.pinnedHost && url.port === '';
  }
  if (rule.allowCustom)
    return url.protocol === 'https:' || kind === 'nonpublic' || host === '[::1]';
  const pinned =
    rule.pinnedHost === undefined || (url.hostname === rule.pinnedHost && url.port === '');
  return url.protocol === 'https:' && kind === 'public' && pinned;
}
