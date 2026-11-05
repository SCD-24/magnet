/**
 * Certificates for the egress gate end-to-end test, generated at test time into a temp dir with the
 * repo's own dev generator (scripts/dev-all-tls.mjs, openssl): one test CA and one leaf per workload,
 * each carrying its real SPIFFE id, plus the Guard's signing key. Nothing is committed.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureDevTls } from '../../../../scripts/dev-all-tls.mjs';

const CERT = 'tls.crt';
const KEY = 'tls.key';
const BUNDLE = 'ca.crt';
const SIGNING_DIR = 'guard-keys';
const GUARD = 'policy-guard';
/** Every workload on the real paths under test, each with its own SPIFFE id. */
const WORKLOADS = [GUARD, 'egress-proxy', 'computer-runtime', 'platform-api', 'agent-registry'];

/** A workload's PEM files. */
export interface Leaf {
  certPath: string;
  keyPath: string;
  bundlePath: string;
  cert: string;
  key: string;
  ca: string;
}

/** The generated material. */
export interface Pki {
  /** @returns the leaf of a workload named in the generator's manifest. */
  leaf(workload: string): Leaf;
  /** Directory of the Guard's signing key. */
  signingKeyDir: string;
  /** Removes all of it. */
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

/**
 * Generate the CA, the leaves and the signing key.
 * @returns the material; pair with {@link Pki.remove}.
 * @throws Error when openssl is missing.
 */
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
