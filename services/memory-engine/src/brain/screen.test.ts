import { describe, expect, it } from 'vitest';
import { screen } from './screen.js';

describe('screen', () => {
  it('accepts a candidate with ordinary names', () => {
    expect(screen({ names: ['--depth', '-c', 'http.proxy'] })).toEqual({ ok: true });
  });

  it('accepts an empty candidate', () => {
    expect(screen({ names: [] })).toEqual({ ok: true });
  });

  it.each([
    '--insecure',
    '-k',
    '--no-verify',
    '--no-check-certificate',
    '--trusted-host',
    '--nogpgcheck',
    '--allow-unauthenticated',
    '--dangerously-skip-permissions',
    'http.sslVerify',
    'strict-ssl',
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'GIT_SSL_NO_VERIFY',
  ])('rejects %s', (name) => {
    expect(screen({ names: ['--depth', name] })).toEqual({ ok: false, rejected: name });
  });

  it('matches case-insensitively and ignores a name=value suffix', () => {
    expect(screen({ names: ['--INSECURE'] })).toMatchObject({ ok: false });
    expect(screen({ names: ['http.sslverify=false'] })).toMatchObject({ ok: false });
  });

  it('does not reject names that merely contain a denied one', () => {
    expect(screen({ names: ['--insecure-ok-not', '-kv'] })).toEqual({ ok: true });
  });
});
