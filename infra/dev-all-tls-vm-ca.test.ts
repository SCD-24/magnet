import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureDevTls } from '../scripts/dev-all-tls.mjs';

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;
const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-tls-vmca-test-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const touch = (path: string, content = 'existing'): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

/** Spy exec: writes dummy content at -out/-keyout paths. */
const makeExec = () => {
  const calls: string[][] = [];
  const exec = vi.fn((file: string, args: string[]) => {
    calls.push([file, ...args]);
    args.forEach((arg, index) => {
      if (arg === '-out' || arg === '-keyout') writeFileSync(args[index + 1], 'dummy');
    });
    return Buffer.from('');
  });
  return { exec, calls };
};

const listFiles = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[]).filter((rel) =>
    statSync(join(dir, rel)).isFile(),
  );

const openssl = (...args: string[]) => spawnSync('openssl', args, { encoding: 'utf8' });

const SECONDS_PER_DAY = 86400;
const VM_CA_DAYS = 3650;
const tlsEnv = {
  EGRESS_TLS_CERT: 'tls.crt',
  EGRESS_TLS_KEY: 'tls.key',
  EGRESS_TLS_BUNDLE: 'b.pem',
};
/** Small fixture: egress-proxy holds the VM CA key, computer-runtime only the cert. */
const vmCaManifest = (withVmCa = true) => ({
  services: [
    {
      name: 'egress-proxy',
      mtls: { prefix: 'EGRESS', mountPath: '/tls' },
      env: tlsEnv,
      secretFiles: withVmCa ? [{ mountPath: '/vm-ca', keys: ['ca.crt', 'ca.key'] }] : [],
    },
    {
      name: 'computer-runtime',
      secretFiles: [
        ...(withVmCa ? [{ mountPath: '/vm-ca', keys: ['ca.crt'] }] : []),
        { mountPath: '/vm-issuer', keys: ['vm-issuer.crt', 'vm-issuer.key'] },
      ],
    },
  ],
});
const text = (path: string): string => readFileSync(path, 'utf8');

describe('vm-ca (spy exec)', () => {
  it('fills both services from one shared CA and keeps the key out of computer-runtime', () => {
    const dir = tmp();
    const { exec, calls } = makeExec();
    ensureDevTls({ manifest: vmCaManifest(), tlsDir: dir, exec });

    const shared = text(join(dir, 'vm-ca', 'ca.crt'));
    expect(text(join(dir, 'egress-proxy', 'vm-ca', 'ca.crt'))).toBe(shared);
    expect(text(join(dir, 'computer-runtime', 'vm-ca', 'ca.crt'))).toBe(shared);
    expect(text(join(dir, 'egress-proxy', 'vm-ca', 'ca.key'))).toBe(
      text(join(dir, 'vm-ca', 'ca.key')),
    );
    expect(statSync(join(dir, 'egress-proxy', 'vm-ca', 'ca.key')).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'computer-runtime', 'vm-ca'))).toEqual(['ca.crt']);
    const outs = calls.map((c) => c[c.indexOf('-out') + 1]);
    expect(outs).toContain(join(dir, 'vm-ca', 'ca.crt'));
    expect(outs).toContain(join(dir, 'computer-runtime', 'vm-issuer', 'vm-issuer.crt'));
    const signed = calls.filter((c) => c[1] === 'x509').map((c) => c[c.indexOf('-out') + 1]);
    expect(signed).not.toContain(join(dir, 'vm-ca', 'ca.crt'));
  });

  it('does not call vm-ca-only material an incomplete directory', () => {
    const dir = tmp();
    for (const rel of ['vm-ca/ca.crt', 'vm-ca/ca.key', 'egress-proxy/vm-ca/ca.crt']) {
      touch(join(dir, rel));
    }
    const { exec } = makeExec();
    ensureDevTls({ manifest: vmCaManifest(), tlsDir: dir, exec });
    expect(existsSync(join(dir, 'ca.crt'))).toBe(true);
    expect(text(join(dir, 'vm-ca', 'ca.crt'))).toBe('existing');
    expect(text(join(dir, 'computer-runtime', 'vm-ca', 'ca.crt'))).toBe('existing');
  });
});

describe.skipIf(!hasOpenssl)('vm-ca (real openssl)', () => {
  it('makes a P-256 PKCS#8 CA the Egress Proxy accepts and leaves reruns alone', () => {
    const dir = tmp();
    ensureDevTls({ manifest: vmCaManifest(), tlsDir: dir });
    const crt = join(dir, 'vm-ca', 'ca.crt');
    const key = join(dir, 'vm-ca', 'ca.key');
    const info = openssl(
      'x509',
      '-noout',
      '-subject',
      '-ext',
      'basicConstraints,keyUsage',
      '-in',
      crt,
    );
    expect(info.stdout).toContain('Magnet agent VM CA');
    expect(info.stdout).toMatch(/critical\s+CA:TRUE/);
    expect(info.stdout).toContain('Certificate Sign');
    expect(text(key)).toContain('BEGIN PRIVATE KEY');
    expect(statSync(key).mode & 0o777).toBe(0o600);
    expect(openssl('pkey', '-in', key, '-noout', '-text').stdout).toMatch(/prime256v1/);
    const fromKey = openssl('pkey', '-in', key, '-pubout').stdout;
    expect(openssl('x509', '-in', crt, '-noout', '-pubkey').stdout).toBe(fromKey);
    const checkend = (days: number) =>
      openssl('x509', '-in', crt, '-noout', '-checkend', String(days * SECONDS_PER_DAY)).status;
    expect(checkend(VM_CA_DAYS - 2)).toBe(0);
    expect(checkend(VM_CA_DAYS + 1)).toBe(1);

    const all = (): string[] => listFiles(dir).map((rel) => `${rel}:${text(join(dir, rel))}`);
    const before = all();
    expect(ensureDevTls({ manifest: vmCaManifest(), tlsDir: dir }).status).toBe('skipped');
    expect(all()).toEqual(before);
  });

  it('adds the VM CA to a directory that already has a root CA without touching the rest', () => {
    const dir = tmp();
    ensureDevTls({ manifest: vmCaManifest(false), tlsDir: dir });
    const before = Object.fromEntries(listFiles(dir).map((rel) => [rel, text(join(dir, rel))]));

    const result = ensureDevTls({ manifest: vmCaManifest(), tlsDir: dir });

    expect(result.status).toBe('generated');
    for (const [rel, content] of Object.entries(before)) expect(text(join(dir, rel))).toBe(content);
    expect(text(join(dir, 'computer-runtime', 'vm-ca', 'ca.crt'))).toBe(
      text(join(dir, 'vm-ca', 'ca.crt')),
    );
    expect(existsSync(join(dir, 'egress-proxy', 'vm-ca', 'ca.key'))).toBe(true);
  });
});
