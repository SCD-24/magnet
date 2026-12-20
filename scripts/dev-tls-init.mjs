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

export const RUST_SERVICE_UID = 65532;
export const NODE_SERVICE_UID = 10001;
export const SPIRE_SERVER_UID = 1000;
export const SPIRE_AGENT_CN = 'spire-agent';
const SPIRE_AGENT_CERT_DAYS = '365';
export const VAULT_TLS_DIR = 'vault';
export const VAULT_TLS_SAN = 'DNS:vault,DNS:localhost,IP:127.0.0.1';
const VAULT_CERT_DAYS = '365';
export const KEYCLOAK_UID = 1000;
export const KEYCLOAK_TLS_DIR = 'keycloak';
export const KEYCLOAK_TLS_SAN = 'DNS:keycloak,DNS:localhost,IP:127.0.0.1';
export const POSTGRES_TLS_DIR = 'postgres';
export const POSTGRES_TLS_SAN = 'DNS:postgres,DNS:localhost,IP:127.0.0.1';
const MODE_PRIVATE = 0o600;
const MODE_PUBLIC = 0o644;
export const SERVICE_UID = RUST_SERVICE_UID;

export function chownTree(path, id) {
  chownSync(path, id, id);
  if (!lstatSync(path).isDirectory()) return;
  for (const entry of readdirSync(path)) chownTree(join(path, entry), id);
}

export function serviceTlsUid(svc) {
  return svc?.language === 'node' ? NODE_SERVICE_UID : RUST_SERVICE_UID;
}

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

function writeSpireServerCa(tlsDir) {
  const dir = join(tlsDir, 'spire-server');
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(tlsDir, 'ca.crt'), join(dir, 'ca.crt'));
  copyFileSync(join(tlsDir, 'ca.key'), join(dir, 'ca.key'));
  chmodSync(join(dir, 'ca.crt'), MODE_PUBLIC);
  chmodSync(join(dir, 'ca.key'), MODE_PRIVATE);
  if (process.getuid?.() === 0) chownTree(dir, SPIRE_SERVER_UID);
}

function signedByCa(caCert, cert) {
  if (!existsSync(cert)) return false;
  try {
    execFileSync('openssl', ['verify', '-CAfile', caCert, cert], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function writeSpireAgentCsr(key, csr) {
  writeKeyAndCsr(key, csr, SPIRE_AGENT_CN);
}

function writeKeyAndCsr(key, csr, cn) {
  const req = ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'];
  req.push('-nodes', '-keyout', key, '-subj', `/CN=${cn}`, '-out', csr);
  execFileSync('openssl', req, { stdio: 'ignore' });
  chmodSync(key, MODE_PRIVATE);
}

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

export function writeVaultCert(tlsDir) {
  const spec = { dir: VAULT_TLS_DIR, cn: 'vault', san: VAULT_TLS_SAN, days: VAULT_CERT_DAYS };
  writeServerCert(tlsDir, spec);
}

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

export function writePostgresCert(tlsDir) {
  const spec = {
    dir: POSTGRES_TLS_DIR,
    cn: 'postgres',
    san: POSTGRES_TLS_SAN,
    days: VAULT_CERT_DAYS,
  };
  writeServerCert(tlsDir, spec);
}

export function ensureSpireMaterial(tlsDir) {
  if (!existsSync(join(tlsDir, 'ca.crt')) || !existsSync(join(tlsDir, 'ca.key'))) return;
  writeSpireServerCa(tlsDir);
  writeSpireAgentCert(tlsDir);
  writeVaultCert(tlsDir);
  writeKeycloakCert(tlsDir);
  writePostgresCert(tlsDir);
}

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
