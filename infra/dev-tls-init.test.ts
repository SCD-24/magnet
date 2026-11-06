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
