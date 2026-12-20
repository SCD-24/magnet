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

type HostKind = 'public' | 'nonpublic' | 'ipv6';

export interface BaseUrlRule {
  pinnedHost?: string;
  allowCustom: boolean;
}

function parse(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

const NON_PUBLIC_V4: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
];

const BITS_PER_OCTET = 8;
const V4_BITS = 32;
const BASE_TWO = 2;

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
  if (!host.includes('.')) return true;
  return NON_PUBLIC_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

function classify(host: string): HostKind {
  if (host.startsWith('[')) return 'ipv6';
  const v4 = v4Number(host);
  if (v4 !== undefined) return NON_PUBLIC_V4.some((c) => inCidr(v4, c)) ? 'nonpublic' : 'public';
  return isNonPublicName(host) ? 'nonpublic' : 'public';
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

const hostOf = (url: URL): string => url.hostname.toLowerCase().replace(/\.$/, '');

export function isAcceptableBaseUrl(raw: string, rule: BaseUrlRule): boolean {
  const url = parse(raw);
  if (url === undefined) return false;
  const bare = url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  if (!bare || (url.protocol !== 'https:' && url.protocol !== 'http:')) return false;
  const host = hostOf(url);
  const kind = classify(host);
  if (rule.allowCustom && rule.pinnedHost !== undefined) {
    if (LOOPBACK_HOSTS.has(host)) return true;
    return url.protocol === 'https:' && url.hostname === rule.pinnedHost && url.port === '';
  }
  if (rule.allowCustom)
    return url.protocol === 'https:' || kind === 'nonpublic' || host === '[::1]';
  const pinned =
    rule.pinnedHost === undefined || (url.hostname === rule.pinnedHost && url.port === '');
  return url.protocol === 'https:' && kind === 'public' && pinned;
}
