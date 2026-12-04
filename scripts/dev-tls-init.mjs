/**
 * Compose `tls-init` one-shot: creates the dev CA, per-service mTLS certs and the policy-guard
 * signing key under the mounted TLS directory when they are missing (see dev-all-tls.mjs).
 * Idempotent: existing complete material is left alone. Runs as root inside the container, so it
 * hands each service directory to the unprivileged uid/gid that service's image runs as
 * (Node images: 10001; Rust/distroless: 65532). Re-applies ownership on every run so an older
 * all-65532 tree still works after `docker compose up` without `down -v` (#309).
 * Also writes the SPIRE material: a copy of the dev CA for spire-server's disk UpstreamAuthority
 * (so issued SVIDs chain to the CA policy-guard trusts) and spire-agent's x509pop node cert, so
 * the agent attests with no join token.
 * Also issues Vault's server certificate from the dev CA (`vault/`, #819), so the Compose Vault
 * listener can serve TLS that every service already trusts through its `bundle.pem`.
 * Likewise Keycloak's server certificate (`keycloak/`, #919, #933) for its https listener and the realm-security one-shot.
 * And the bundled Postgres server certificate (`postgres/`, PQC-5c), which every Magnet database client verifies.
 *
 * Usage: node scripts/dev-tls-init.mjs <manifest.yaml> <tlsDir>
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { ensureDevTls } from './dev-all-tls.mjs';

/** uid/gid of Rust service images (deploy/docker/rust-service.Dockerfile). */
export const RUST_SERVICE_UID = 65532;
/** uid/gid of Node service images (deploy/docker/node-service.Dockerfile). */
export const NODE_SERVICE_UID = 10001;
/** uid/gid of the spire-server image (ghcr.io/spiffe/spire-server). */
export const SPIRE_SERVER_UID = 1000;
/** Subject CN of spire-agent's x509pop cert; server.conf's agent_path_template puts it in the agent's SPIFFE ID. */
export const SPIRE_AGENT_CN = 'spire-agent';
/** Validity of the spire-agent node cert, matching the dev CA's. */
const SPIRE_AGENT_CERT_DAYS = '365';
/** Directory (under the TLS dir) of Vault's server cert, key and CA copy (#819). */
export const VAULT_TLS_DIR = 'vault';
/**
 * Names Vault is reached by: `vault` on the Compose network, localhost/127.0.0.1 from the host
 * (published port) and from Vault's own container (entrypoint.sh, healthcheck).
 */
export const VAULT_TLS_SAN = 'DNS:vault,DNS:localhost,IP:127.0.0.1';
/** Validity of Vault's server cert; tls-init re-issues it once it no longer verifies. */
const VAULT_CERT_DAYS = '365';
/** uid/gid of the Keycloak image (quay.io/keycloak/keycloak runs as 1000). */
export const KEYCLOAK_UID = 1000;
/** Directory (under the TLS dir) of Keycloak's server cert, key and CA copy (#919, #933). */
export const KEYCLOAK_TLS_DIR = 'keycloak';
/**
 * Names Keycloak is reached by on the Compose network: `keycloak` (the services and the realm-security
 * one-shot, https://keycloak:8443) and localhost/127.0.0.1 from the host and Keycloak's own container.
 */
export const KEYCLOAK_TLS_SAN = 'DNS:keycloak,DNS:localhost,IP:127.0.0.1';
/** Directory (under the TLS dir) of the bundled Postgres server cert, key and CA copy (PQC-5c). */
export const POSTGRES_TLS_DIR = 'postgres';
/**
 * Names Postgres is reached by: `postgres` on the Compose network (every Magnet client verifies this
 * host name, `sslmode=verify-full`), localhost/127.0.0.1 from the host (published port) and from the
 * container's own healthcheck.
 */
export const POSTGRES_TLS_SAN = 'DNS:postgres,DNS:localhost,IP:127.0.0.1';
const MODE_PRIVATE = 0o600;
const MODE_PUBLIC = 0o644;
/** @deprecated Prefer RUST_SERVICE_UID; kept for callers that still import SERVICE_UID. */
export const SERVICE_UID = RUST_SERVICE_UID;

/**
 * Recursively chown a path.
 * @param {string} path - file or directory.
 * @param {number} id - uid and gid.
 * @returns {void}
 */
export function chownTree(path, id) {
  chownSync(path, id, id);
  if (!lstatSync(path).isDirectory()) return;
  for (const entry of readdirSync(path)) chownTree(join(path, entry), id);
}

/**
 * uid/gid for a manifest service's TLS directory.
 * @param {{ language?: string } | undefined} svc - deploy/services.yaml entry.
 * @returns {number}
 */
export function serviceTlsUid(svc) {
  return svc?.language === 'node' ? NODE_SERVICE_UID : RUST_SERVICE_UID;
}

/**
 * Hand each per-service TLS tree to the uid that service's image runs as. Safe to call on every
 * tls-init run (including when material already exists) so ownership fixes itself on compose up.
 * @param {{ services?: Array<{ name: string, language?: string }> }} manifest - parsed services.yaml.
 * @param {string} tlsDir - TLS directory.
 * @returns {void}
 */
export function applyServiceOwnership(manifest, tlsDir) {
  if (process.getuid?.() !== 0) return;
  if (!existsSync(tlsDir)) return;
  chownSync(tlsDir, RUST_SERVICE_UID, RUST_SERVICE_UID);
  for (const name of ['ca.crt', 'ca.key']) {
    const path = join(tlsDir, name);
    if (existsSync(path)) chownSync(path, RUST_SERVICE_UID, RUST_SERVICE_UID);
  }
  for (const svc of manifest.services ?? []) {
    const dir = join(tlsDir, svc.name);
    if (!existsSync(dir)) continue;
    if (!existsSync(join(dir, 'tls.key')) && !existsSync(join(dir, 'guard-keys'))) continue;
    chownTree(dir, serviceTlsUid(svc));
  }
}

/**
 * Copy the dev CA into spire-server's directory (re-copied on every run, so a regenerated CA
 * propagates) and hand it to the spire-server user.
 * @param {string} tlsDir - TLS directory holding ca.crt and ca.key.
 * @returns {void}
 */
function writeSpireServerCa(tlsDir) {
  const dir = join(tlsDir, 'spire-server');
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(tlsDir, 'ca.crt'), join(dir, 'ca.crt'));
  copyFileSync(join(tlsDir, 'ca.key'), join(dir, 'ca.key'));
  chmodSync(join(dir, 'ca.crt'), MODE_PUBLIC);
  chmodSync(join(dir, 'ca.key'), MODE_PRIVATE);
  if (process.getuid?.() === 0) chownTree(dir, SPIRE_SERVER_UID);
}

/**
 * Whether a cert exists and verifies against the dev CA.
 * @param {string} caCert - CA certificate path.
 * @param {string} cert - certificate path.
 * @returns {boolean}
 */
function signedByCa(caCert, cert) {
  if (!existsSync(cert)) return false;
  try {
    execFileSync('openssl', ['verify', '-CAfile', caCert, cert], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Create spire-agent's key and a CSR for it (CN spire-agent).
 * @param {string} key - private key path to write.
 * @param {string} csr - CSR path to write.
 * @returns {void}
 */
function writeSpireAgentCsr(key, csr) {
  writeKeyAndCsr(key, csr, SPIRE_AGENT_CN);
}

/**
 * Create a P-256 key (mode 0600) and a CSR for it with subject CN `cn`.
 * @param {string} key - private key path to write.
 * @param {string} csr - CSR path to write.
 * @param {string} cn - subject common name.
 * @returns {void}
 */
function writeKeyAndCsr(key, csr, cn) {
  const req = ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'];
  req.push('-nodes', '-keyout', key, '-subj', `/CN=${cn}`, '-out', csr);
  execFileSync('openssl', req, { stdio: 'ignore' });
  chmodSync(key, MODE_PRIVATE);
}

/**
 * Issue spire-agent's x509pop node cert from the dev CA, unless a valid one exists.
 * @param {string} tlsDir - TLS directory holding ca.crt and ca.key.
 * @returns {void}
 */
function writeSpireAgentCert(tlsDir) {
  const dir = join(tlsDir, 'spire-agent');
  const [caCert, cert] = [join(tlsDir, 'ca.crt'), join(dir, 'agent.crt')];
  if (signedByCa(caCert, cert)) return;
  mkdirSync(dir, { recursive: true });
  const [csr, ext] = [join(dir, 'agent.csr'), join(dir, 'agent.ext')];
  writeSpireAgentCsr(join(dir, 'agent.key'), csr);
  writeFileSync(ext, 'keyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n');
  const sign = ['x509', '-req', '-in', csr, '-CA', caCert, '-CAkey', join(tlsDir, 'ca.key')];
  sign.push('-CAserial', join(dir, 'ca.srl'), '-CAcreateserial', '-days', SPIRE_AGENT_CERT_DAYS);
  execFileSync('openssl', [...sign, '-extfile', ext, '-out', cert], { stdio: 'ignore' });
  for (const tmp of [ext, csr]) rmSync(tmp, { force: true });
  chmodSync(cert, MODE_PUBLIC);
}

/**
 * Issue a TLS server cert (`<name>/tls.crt`, `<name>/tls.key`) from the dev CA, unless one that still verifies
 * against the current CA exists, and copy the CA to `<name>/ca.crt` (re-copied on every run, so a regenerated CA
 * propagates). Server auth only: the server never presents it as a client.
 * @param {string} tlsDir - TLS directory holding ca.crt and ca.key.
 * @param {{dir: string, cn: string, san: string, days: string}} spec - target directory, subject CN, SAN list, validity.
 * @returns {string} the directory the files are in.
 */
function writeServerCert(tlsDir, spec) {
  const dir = join(tlsDir, spec.dir);
  mkdirSync(dir, { recursive: true });
  const caCert = join(tlsDir, 'ca.crt');
  copyFileSync(caCert, join(dir, 'ca.crt'));
  chmodSync(join(dir, 'ca.crt'), MODE_PUBLIC);
  const [cert, key] = [join(dir, 'tls.crt'), join(dir, 'tls.key')];
  if (existsSync(key) && signedByCa(caCert, cert)) return dir;
  const [csr, ext] = [join(dir, 'tls.csr'), join(dir, 'tls.ext')];
  writeKeyAndCsr(key, csr, spec.cn);
  const usage = 'keyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n';
  writeFileSync(ext, `subjectAltName=${spec.san}\nbasicConstraints=CA:FALSE\n${usage}`);
  const sign = ['x509', '-req', '-in', csr, '-CA', caCert, '-CAkey', join(tlsDir, 'ca.key')];
  sign.push('-CAserial', join(dir, 'ca.srl'), '-CAcreateserial', '-days', spec.days);
  try {
    execFileSync('openssl', [...sign, '-extfile', ext, '-out', cert], { stdio: 'ignore' });
  } finally {
    for (const tmp of [ext, csr]) rmSync(tmp, { force: true });
  }
  chmodSync(cert, MODE_PUBLIC);
  return dir;
}

/**
 * Issue Vault's TLS server cert (`vault/tls.crt`, `vault/tls.key`) from the dev CA (see writeServerCert).
 * Ownership is left to the Vault side: the `vault` user's uid is resolved in the Vault image, not here.
 * @param {string} tlsDir - TLS directory holding ca.crt and ca.key.
 * @returns {void}
 */
export function writeVaultCert(tlsDir) {
  const spec = { dir: VAULT_TLS_DIR, cn: 'vault', san: VAULT_TLS_SAN, days: VAULT_CERT_DAYS };
  writeServerCert(tlsDir, spec);
}

/**
 * Issue Keycloak's TLS server cert (`keycloak/tls.crt`, `keycloak/tls.key`, `keycloak/ca.crt`) from the dev CA (#919,
 * #933). Keycloak's image runs as uid 1000 and the key is 0600, so as root the directory is handed to that uid
 * (every run, like the service material); the realm-security one-shot reads only ca.crt (0644).
 * @param {string} tlsDir - TLS directory holding ca.crt and ca.key.
 * @returns {void}
 */
export function writeKeycloakCert(tlsDir) {
  const spec = {
    dir: KEYCLOAK_TLS_DIR,
    cn: 'keycloak',
    san: KEYCLOAK_TLS_SAN,
    days: VAULT_CERT_DAYS,
  };
  const dir = writeServerCert(tlsDir, spec);
  if (process.getuid?.() === 0) chownTree(dir, KEYCLOAK_UID);
}

/**
 * Issue the bundled Postgres server cert (`postgres/tls.crt`, `postgres/tls.key`, `postgres/ca.crt`) from the dev CA
 * (PQC-5c). The key stays 0600 and root-owned: the postgres container copies it to its own
 * directory with the right owner and mode (docker-compose.yml entrypoint), so no chown to uid 999 is
 * needed and a Windows bind mount works too. Clients read only ca.crt (0644, re-copied on every run).
 * @param {string} tlsDir - TLS directory holding ca.crt and ca.key.
 * @returns {void}
 */
export function writePostgresCert(tlsDir) {
  const spec = {
    dir: POSTGRES_TLS_DIR,
    cn: 'postgres',
    san: POSTGRES_TLS_SAN,
    days: VAULT_CERT_DAYS,
  };
  writeServerCert(tlsDir, spec);
}

/**
 * Write the SPIRE material (see the file comment) once the dev CA exists.
 * @param {string} tlsDir - TLS directory.
 * @returns {void}
 */
export function ensureSpireMaterial(tlsDir) {
  if (!existsSync(join(tlsDir, 'ca.crt')) || !existsSync(join(tlsDir, 'ca.key'))) return;
  writeSpireServerCa(tlsDir);
  writeSpireAgentCert(tlsDir);
  writeVaultCert(tlsDir);
  writeKeycloakCert(tlsDir);
  writePostgresCert(tlsDir);
}

/**
 * Generate missing material and (as root) make it readable by each service user.
 * @param {string} manifestPath - deploy/services.yaml.
 * @param {string} tlsDir - TLS directory.
 * @returns {ReturnType<typeof ensureDevTls>} generation result.
 */
export function run(manifestPath, tlsDir) {
  const manifest = parse(readFileSync(manifestPath, 'utf8'));
  const result = ensureDevTls({ manifest, tlsDir });
  applyServiceOwnership(manifest, tlsDir);
  ensureSpireMaterial(tlsDir);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [manifestPath, tlsDir] = process.argv.slice(2);
  if (!manifestPath || !tlsDir) {
    console.error('usage: dev-tls-init.mjs <manifest.yaml> <tlsDir>');
    process.exit(2);
  }
  const result = run(manifestPath, tlsDir);
  const what =
    result.status === 'generated' ? `generated for ${result.services.join(', ')}` : 'present';
  console.log(`tls-init: dev TLS material ${what} in ${result.dir}`);
}
