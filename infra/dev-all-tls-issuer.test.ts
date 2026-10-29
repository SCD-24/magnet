import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ensureDevTls } from '../scripts/dev-all-tls.mjs';

interface Service {
  name: string;
  secretFiles?: unknown;
  compose?: { tls?: unknown; env?: Record<string, string> };
}
interface Manifest {
  services: Service[];
}

const manifest = parse(
  readFileSync(fileURLToPath(new URL('../deploy/services.yaml', import.meta.url)), 'utf8'),
) as Manifest;
const hasOpenssl = spawnSync('openssl', ['version']).status === 0;
const openssl = (...args: string[]) => spawnSync('openssl', args, { encoding: 'utf8' });

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-tls-issuer-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasOpenssl)('vm-issuer CA and agent-worker client cert (real openssl)', () => {
  const issuerDir = '/var/run/magnet/vm-issuer';
  const withIssuer = (): Manifest => {
    const copy = structuredClone(manifest) as Manifest;
    const byName = (name: string) => copy.services.find((s) => s.name === name)!;
    byName('computer-runtime').secretFiles = [
      {
        mountPath: issuerDir,
        path: 'magnet/computer-runtime/vm-issuer',
        keys: ['vm-issuer.crt', 'vm-issuer.key'],
      },
    ];
    const worker = byName('agent-worker');
    worker.compose = {
      ...worker.compose,
      tls: { prefix: 'COMPUTER', mountPath: '/var/run/magnet/tls' },
    };
    worker.compose.env = {
      ...worker.compose.env,
      COMPUTER_TLS_CERT: '/var/run/magnet/tls/tls.crt',
      COMPUTER_TLS_KEY: '/var/run/magnet/tls/tls.key',
      COMPUTER_TLS_CA: '/var/run/magnet/tls/bundle.pem',
    };
    return copy;
  };

  it('issues a pathlen:0 vm-issuer whose leaves verify against the computer-runtime bundle', () => {
    const dir = tmp();
    ensureDevTls({ manifest: withIssuer(), tlsDir: dir });
    const cr = join(dir, 'computer-runtime');
    const issuer = join(cr, 'vm-issuer', 'vm-issuer.crt');
    const issuerKey = join(cr, 'vm-issuer', 'vm-issuer.key');
    expect(statSync(issuerKey).mode & 0o077).toBe(0);

    const text = openssl('x509', '-noout', '-text', '-in', issuer).stdout;
    expect(text).toMatch(/CA:TRUE, pathlen:0/);
    expect(text).toMatch(/Certificate Sign, CRL Sign/);

    const work = tmp();
    const leaf = join(work, 'leaf.crt');
    const ext = join(work, 'ext.cnf');
    const san =
      'subjectAltName=URI:spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAY,DNS:vm-daemon';
    writeFileSync(
      ext,
      `${san}\nextendedKeyUsage=serverAuth,clientAuth\nbasicConstraints=CA:FALSE\n`,
    );
    const csr = join(work, 'leaf.csr');
    const gen = ['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
    expect(
      openssl(...gen, '-keyout', join(work, 'leaf.key'), '-out', csr, '-subj', '/CN=vm').status,
    ).toBe(0);
    const sign = [
      'x509',
      '-req',
      '-in',
      csr,
      '-CA',
      issuer,
      '-CAkey',
      issuerKey,
      '-CAcreateserial',
    ];
    expect(openssl(...sign, '-out', leaf, '-days', '1', '-extfile', ext).status).toBe(0);

    const bundle = join(cr, 'bundle.pem');
    const ok = openssl('verify', '-CAfile', bundle, '-untrusted', issuer, leaf);
    expect(ok.status, ok.stderr).toBe(0);
    const bare = openssl('verify', '-CAfile', bundle, leaf);
    expect(bare.status).not.toBe(0);
  });

  it('gives agent-worker a leaf with SPIFFE URI spiffe://magnet.local/agent-worker', () => {
    const dir = tmp();
    ensureDevTls({ manifest: withIssuer(), tlsDir: dir });
    const crt = join(dir, 'agent-worker', 'tls.crt');
    expect(openssl('verify', '-CAfile', join(dir, 'ca.crt'), crt).status).toBe(0);
    const san = openssl('x509', '-noout', '-ext', 'subjectAltName', '-in', crt).stdout;
    expect(san).toContain('URI:spiffe://magnet.local/agent-worker');
  });
});
