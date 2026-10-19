/**
 * Compose `tls-init` one-shot: creates the dev CA, per-service mTLS certs and the policy-guard
 * signing key under the mounted TLS directory when they are missing (see dev-all-tls.mjs).
 * Idempotent: existing complete material is left alone. Runs as root inside the container, so it
 * hands each service directory to the unprivileged uid/gid that service's image runs as
 * (Node images: 10001; Rust/distroless: 65532). Re-applies ownership on every run so an older
 * all-65532 tree still works after `docker compose up` without `down -v` (#309).
 *
 * Usage: node scripts/dev-tls-init.mjs <manifest.yaml> <tlsDir>
 */
import { chownSync, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { ensureDevTls } from './dev-all-tls.mjs';

/** uid/gid of Rust service images (deploy/docker/rust-service.Dockerfile). */
export const RUST_SERVICE_UID = 65532;
/** uid/gid of Node service images (deploy/docker/node-service.Dockerfile). */
export const NODE_SERVICE_UID = 10001;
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
 * Generate missing material and (as root) make it readable by each service user.
 * @param {string} manifestPath - deploy/services.yaml.
 * @param {string} tlsDir - TLS directory.
 * @returns {ReturnType<typeof ensureDevTls>} generation result.
 */
export function run(manifestPath, tlsDir) {
  const manifest = parse(readFileSync(manifestPath, 'utf8'));
  const result = ensureDevTls({ manifest, tlsDir });
  applyServiceOwnership(manifest, tlsDir);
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
