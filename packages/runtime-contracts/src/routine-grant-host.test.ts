import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { IANA_TLDS } from './routine-grant-tlds.js';
import { isGrantableHost, routineGrantSchema } from './routine-grant.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const NOW = 1_800_000_000;

function grant(hosts: string[]): unknown {
  return {
    routine_id: ULID,
    spec_hash: 'a'.repeat(64),
    created_at: NOW - 10,
    expires_at: NOW + 3600,
    hosts,
    limits: { wall_clock_s: 3600, cpu_s: 3600, memory_mib: 512, processes: 32 },
    commands: [{ action: 'exec', command: 'ls -la', mode: 'none', ports: [] }],
  };
}

describe('routine grant hosts (infosec M1 of #1316)', () => {
  it('the fixture itself is a valid grant, so a refusal below is about the host', () => {
    expect(routineGrantSchema.safeParse(grant(['example.com'])).success).toBe(true);
  });

  it('refuses a host that is an IP address in any spelling, a private name or malformed (infosec M1)', () => {
    const refused = [
      '169.254.169.254',
      '127.0.0.1',
      '10.0.0.1',
      '192.168.1.1',
      '100.64.0.1',
      '0',
      '0.0.0.0',
      '0x7f.1',
      '2130706433',
      '017700000001',
      'localhost',
      'foo.localhost',
      'metadata.google.internal',
      'printer.local',
      'host.lan',
      'router.home.arpa',
      'kubernetes.default.svc',
      'redis.svc',
      // Short in-cluster and reserved names: the last label is no TLD of the IANA root zone.
      'postgres.default',
      'minio.magnet-system',
      'foo.test',
      'foo.invalid',
      'api.example',
      'db.corp',
      'host.home',
      '1.0.0.127.in-addr.arpa',
      'metadata',
      'a..b',
      '.example.com',
      '-a.example.com',
      'a-.example.com',
      'a'.repeat(64) + '.example.com',
      ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63), 'com'].join('.'),
      'Example.com',
      'exa_mple.com',
      '[::1]',
      '::1',
      'example.com.',
    ];
    for (const host of refused) {
      expect(routineGrantSchema.safeParse(grant([host])).success, host).toBe(false);
    }
    expect(isGrantableHost('a'.repeat(63) + '.example.com')).toBe(true);
    expect(isGrantableHost('notlocal.example.com')).toBe(true);
    expect(isGrantableHost('local.example.com')).toBe(true);
    expect(isGrantableHost('svc.example.com')).toBe(true);
    // Real TLDs, ASCII and punycode, and a new gTLD.
    for (const host of [
      'example.org',
      'example.io',
      'example.xn--p1ai',
      'example.app',
      'a.b.co.uk',
    ]) {
      expect(isGrantableHost(host), host).toBe(true);
    }
  });

  it('has the IANA TLD list well formed: one whole name per entry, as many as the IANA file version in the header', () => {
    expect(IANA_TLDS.size).toBeGreaterThan(1000);
    // A name is letters only, or `xn--` plus a punycode body: a fragment such as `xn` or `l1acc` fails.
    for (const tld of IANA_TLDS) expect(tld, tld).toMatch(/^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/);
    for (const name of ['localhost', 'local', 'internal', 'svc', 'test', 'invalid', 'example']) {
      expect(IANA_TLDS.has(name), name).toBe(false);
    }
    for (const name of ['com', 'org', 'io', 'arpa', 'xn--p1ai'])
      expect(IANA_TLDS.has(name), name).toBe(true);
    // The list was once wrapped inside names: `xn--l1acc` came out as `xn--` + `l1acc`.
    for (const name of ['xn--l1acc', 'xn--mgbbh1a', 'xn--vermgensberater-ctb', 'xn--w4rs40l'])
      expect(IANA_TLDS.has(name), name).toBe(true);
    for (const fragment of ['xn', 'l1acc', '--mgbbh1a71e', 'xn--', 'mgbaam7a8h', '30rr7y'])
      expect(IANA_TLDS.has(fragment), fragment).toBe(false);
    // The header names the IANA file version and its entry count; the set must have that many.
    const header = readFileSync(new URL('./routine-grant-tlds.ts', import.meta.url), 'utf8');
    const match = /Version (\d{10}), (\d+) entries/.exec(header);
    expect(match, 'header names "Version <n>, <count> entries"').not.toBeNull();
    expect(IANA_TLDS.size).toBe(Number(match?.[2]));
  });
});
