import { describe, expect, it } from 'vitest';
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
  });
});
