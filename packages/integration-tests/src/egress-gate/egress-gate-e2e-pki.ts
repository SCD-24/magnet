import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureDevTls } from '../../../../scripts/dev-all-tls.mjs';

const CERT = 'tls.crt';
const KEY = 'tls.key';
const BUNDLE = 'ca.crt';
const SIGNING_DIR = 'guard-keys';
const GUARD = 'policy-guard';
const WORKLOADS = [GUARD, 'egress-proxy', 'computer-runtime', 'platform-api', 'agent-registry'];

export interface Leaf {
  certPath: string;
  keyPath: string;
  bundlePath: string;
  cert: string;
  key: string;
  ca: string;
}

export interface Pki {
  leaf(workload: string): Leaf;
  signingKeyDir: string;
  remove(): void;
}

function manifestEntry(name: string): unknown {
  const prefix = name.toUpperCase().replaceAll('-', '_');
  return {
    name,
    mtls: { prefix, mountPath: '/tls' },
    env: {
      [`${prefix}_TLS_CERT`]: `/tls/${CERT}`,
      [`${prefix}_TLS_KEY`]: `/tls/${KEY}`,
      [`${prefix}_TLS_BUNDLE`]: `/tls/${BUNDLE}`,
    },
    ...(name === GUARD
      ? { secretFiles: [{ mountPath: `/${SIGNING_DIR}`, keys: ['e2e.pem', 'e2e.json'] }] }
      : {}),
  };
}

function readLeaf(dir: string, workload: string): Leaf {
  const [certPath, keyPath, bundlePath] = [CERT, KEY, BUNDLE].map((f) => join(dir, workload, f));
  return {
    certPath: certPath as string,
    keyPath: keyPath as string,
    bundlePath: bundlePath as string,
    cert: readFileSync(certPath as string, 'utf8'),
    key: readFileSync(keyPath as string, 'utf8'),
    ca: readFileSync(bundlePath as string, 'utf8'),
  };
}

export function generatePki(): Pki {
  const dir = mkdtempSync(join(tmpdir(), 'egress-gate-e2e-'));
  try {
    ensureDevTls({ manifest: { services: WORKLOADS.map(manifestEntry) }, tlsDir: dir });
    return {
      leaf: (workload) => readLeaf(dir, workload),
      signingKeyDir: join(dir, GUARD, SIGNING_DIR),
      remove: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
