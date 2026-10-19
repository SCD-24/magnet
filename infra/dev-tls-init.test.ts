import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

  it('maps Node TLS dirs to uid 10001 and Rust to 65532 (#309)', () => {
    expect(serviceTlsUid({ language: 'node' })).toBe(NODE_SERVICE_UID);
    expect(serviceTlsUid({ language: 'rust' })).toBe(RUST_SERVICE_UID);
    expect(NODE_SERVICE_UID).toBe(10001);
    expect(RUST_SERVICE_UID).toBe(65532);
  });
});
