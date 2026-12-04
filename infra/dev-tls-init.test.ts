import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NODE_SERVICE_UID,
  RUST_SERVICE_UID,
  run,
  serviceTlsUid,
  writePostgresCert,
  writeVaultCert,
} from '../scripts/dev-tls-init.mjs';

const manifestPath = fileURLToPath(new URL('../deploy/services.yaml', import.meta.url));
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-tls-init-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const modeOf = (path: string): number => statSync(path).mode & 0o777;
const MODE_PRIVATE = 0o600;
const MODE_PUBLIC = 0o644;

describe('tls-init (scripts/dev-tls-init.mjs)', () => {
  it('creates agent-runtime and policy-guard material, then leaves it alone', () => {
    const dir = tempDir();
    const first = run(manifestPath, dir);
    expect(first.status).toBe('generated');
    expect(first.services).toEqual(expect.arrayContaining(['agent-runtime', 'policy-guard']));
    for (const file of ['tls.crt', 'tls.key', 'bundle.pem']) {
      expect(existsSync(join(dir, 'agent-runtime', file)), file).toBe(true);
    }
    expect(existsSync(join(dir, 'policy-guard', 'guard-keys', 'current.pem'))).toBe(true);
    const before = readFileSync(join(dir, 'agent-runtime', 'tls.key'), 'utf8');
    expect(run(manifestPath, dir).status).toBe('skipped');
    expect(readFileSync(join(dir, 'agent-runtime', 'tls.key'), 'utf8')).toBe(before);
  });

  it('gives the agent-runtime cert the SPIFFE id policy-guard authorizes', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    const text = execFileSync(
      'openssl',
      ['x509', '-in', join(dir, 'agent-runtime', 'tls.crt'), '-noout', '-ext', 'subjectAltName'],
      { encoding: 'utf8' },
    );
    expect(text).toContain('URI:spiffe://magnet.local/agent-runtime');
  });

  it('gives channel-gateway and event-ingestion their SPIFFE ids', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    for (const svc of ['channel-gateway', 'event-ingestion']) {
      const text = execFileSync(
        'openssl',
        ['x509', '-in', join(dir, svc, 'tls.crt'), '-noout', '-ext', 'subjectAltName'],
        { encoding: 'utf8' },
      );
      expect(text, svc).toContain(`URI:spiffe://magnet.local/${svc}`);
    }
  });

  it('maps Node TLS dirs to uid 10001 and Rust to 65532 (#309)', () => {
    expect(serviceTlsUid({ language: 'node' })).toBe(NODE_SERVICE_UID);
    expect(serviceTlsUid({ language: 'rust' })).toBe(RUST_SERVICE_UID);
    expect(NODE_SERVICE_UID).toBe(10001);
    expect(RUST_SERVICE_UID).toBe(65532);
  });

  it('creates one VM CA for egress-proxy and computer-runtime, with the key only in the proxy', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    const [proxy, runtime] = ['egress-proxy', 'computer-runtime'].map((svc) =>
      join(dir, svc, 'vm-ca'),
    );
    expect(readFileSync(join(proxy, 'ca.crt'), 'utf8')).toBe(
      readFileSync(join(runtime, 'ca.crt'), 'utf8'),
    );
    expect(existsSync(join(runtime, 'ca.key'))).toBe(false);
    expect(modeOf(join(proxy, 'ca.key'))).toBe(MODE_PRIVATE);
    expect(modeOf(join(proxy, 'ca.crt'))).toBe(MODE_PUBLIC);
    expect(modeOf(join(runtime, 'ca.crt'))).toBe(MODE_PUBLIC);
    // applyServiceOwnership chowns a service dir (vm-ca included) when it holds tls.key.
    for (const svc of ['egress-proxy', 'computer-runtime']) {
      expect(existsSync(join(dir, svc, 'tls.key')), svc).toBe(true);
    }
    if (process.getuid?.() === 0) {
      expect(statSync(join(proxy, 'ca.key')).uid).toBe(RUST_SERVICE_UID);
      expect(statSync(join(runtime, 'ca.crt')).uid).toBe(RUST_SERVICE_UID);
    }
  });

  it('issues a Vault server cert from the dev CA for vault, localhost and 127.0.0.1 (#819)', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    const vault = join(dir, 'vault');
    const ossl = (args: string[]): string =>
      execFileSync('openssl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(ossl(['verify', '-CAfile', join(dir, 'ca.crt'), join(vault, 'tls.crt')])).toContain(
      'OK',
    );
    const ext = ossl([
      'x509',
      '-in',
      join(vault, 'tls.crt'),
      '-noout',
      '-ext',
      'subjectAltName,extendedKeyUsage,basicConstraints',
    ]);
    expect(ext).toMatch(/DNS:vault, DNS:localhost, IP Address:127\.0\.0\.1/);
    expect(ext).toContain('TLS Web Server Authentication');
    expect(ext).not.toContain('TLS Web Client Authentication');
    expect(ext).toContain('CA:FALSE');
    expect(readFileSync(join(vault, 'ca.crt'), 'utf8')).toBe(
      readFileSync(join(dir, 'ca.crt'), 'utf8'),
    );
    expect(modeOf(join(vault, 'tls.key'))).toBe(MODE_PRIVATE);
    expect(modeOf(join(vault, 'tls.crt'))).toBe(MODE_PUBLIC);
    expect(existsSync(join(vault, 'tls.csr'))).toBe(false);
    expect(existsSync(join(vault, 'tls.ext'))).toBe(false);
  });

  it('keeps a valid Vault cert on rerun and re-issues it after the CA changes', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    const key = join(dir, 'vault', 'tls.key');
    const before = readFileSync(key, 'utf8');
    run(manifestPath, dir);
    expect(readFileSync(key, 'utf8')).toBe(before);
    // A new CA in the same dir: the old Vault cert no longer verifies, so it is replaced.
    const other = tempDir();
    run(manifestPath, other);
    for (const f of ['ca.crt', 'ca.key']) {
      execFileSync('cp', [join(other, f), join(dir, f)]);
    }
    writeVaultCert(dir);
    expect(readFileSync(key, 'utf8')).not.toBe(before);
    expect(readFileSync(join(dir, 'vault', 'ca.crt'), 'utf8')).toBe(
      readFileSync(join(other, 'ca.crt'), 'utf8'),
    );
  });

  it('issues a Postgres server cert for postgres, localhost and 127.0.0.1, key 0600 (PQC-5c)', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    const pg = join(dir, 'postgres');
    const ossl = (args: string[]): string =>
      execFileSync('openssl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(ossl(['verify', '-CAfile', join(dir, 'ca.crt'), join(pg, 'tls.crt')])).toContain('OK');
    const ext = ossl([
      'x509',
      '-in',
      join(pg, 'tls.crt'),
      '-noout',
      '-ext',
      'subjectAltName,extendedKeyUsage,basicConstraints',
    ]);
    expect(ext).toMatch(/DNS:postgres, DNS:localhost, IP Address:127\.0\.0\.1/);
    expect(ext).toContain('TLS Web Server Authentication');
    expect(ext).not.toContain('TLS Web Client Authentication');
    expect(ext).toContain('CA:FALSE');
    expect(readFileSync(join(pg, 'ca.crt'), 'utf8')).toBe(
      readFileSync(join(dir, 'ca.crt'), 'utf8'),
    );
    expect(modeOf(join(pg, 'tls.key'))).toBe(MODE_PRIVATE);
    expect(modeOf(join(pg, 'tls.crt'))).toBe(MODE_PUBLIC);
  });

  it('keeps the dev CA and a valid Postgres cert on rerun; re-issues the cert after a CA change', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    const [ca, key] = [join(dir, 'ca.key'), join(dir, 'postgres', 'tls.key')];
    const [caBefore, keyBefore] = [readFileSync(ca, 'utf8'), readFileSync(key, 'utf8')];
    run(manifestPath, dir);
    expect(readFileSync(ca, 'utf8')).toBe(caBefore);
    expect(readFileSync(key, 'utf8')).toBe(keyBefore);
    const other = tempDir();
    run(manifestPath, other);
    for (const f of ['ca.crt', 'ca.key']) execFileSync('cp', [join(other, f), join(dir, f)]);
    writePostgresCert(dir);
    expect(readFileSync(key, 'utf8')).not.toBe(keyBefore);
  });

  it('issues the Postgres cert on an existing install whose CA is already there', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    rmSync(join(dir, 'postgres'), { recursive: true });
    expect(run(manifestPath, dir).status).toBe('skipped');
    expect(existsSync(join(dir, 'postgres', 'tls.key'))).toBe(true);
  });

  it('leaves the VM CA alone on rerun', () => {
    const dir = tempDir();
    run(manifestPath, dir);
    const files = [
      'vm-ca/ca.crt',
      'vm-ca/ca.key',
      'egress-proxy/vm-ca/ca.key',
      'computer-runtime/vm-ca/ca.crt',
    ];
    const read = (): string[] => files.map((file) => readFileSync(join(dir, file), 'utf8'));
    const before = read();
    run(manifestPath, dir);
    expect(read()).toEqual(before);
  });
});
