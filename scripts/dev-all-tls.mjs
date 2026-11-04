/**
 * Local dev mTLS material for `pnpm dev:all`: a throw-away CA, per-service server/client certs and
 * Ed25519 guard signing keys. Layout mirrors the Compose bind mounts (scripts/gen-deploy.mjs):
 * <tlsDir>/<service>/<tls files> and <tlsDir>/<service>/<mount basename>/<secret files>.
 * Everything is derived from deploy/services.yaml. Existing material is never overwritten
 * unless a whole service target is incomplete and a CA is available to re-sign it.
 * Services declare their mTLS files with `mtls` (Helm and Compose) or `compose.tls` (Compose only,
 * e.g. agent-runtime's RUNTIME_TLS_* client cert). Every leaf cert carries one SPIFFE URI SAN,
 * spiffe://magnet.local/<service>, which Policy Guard uses to authorize callers.
 * A `secretFiles` (or Compose-only `compose.secretFiles`) entry may also list `<name>.crt` followed by `<name>.key`: that pair is an
 * intermediate CA (CN <name>, CA:TRUE pathlen:0) signed by the dev CA, for services that mint
 * their own leaves (computer-runtime's `vm-issuer`). List the `.crt` first; it writes both files.
 * A secret dir named `vm-ca` is the exception: each service gets the keys it lists from one shared
 * self-signed CA at <tlsDir>/vm-ca, independent of the dev CA.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

import { issueVmCa, VM_CA_DIR } from './dev-all-tls-vm-ca.mjs';

export const DEV_ALL_TLS_DIR = '../../infra/tls/dev-all';

const VALIDITY_DAYS = 365;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86400;
const MS_PER_SECOND = 1000;
const MODE_PRIVATE = 0o600;
const MODE_PUBLIC = 0o644;
const SPIFFE_PREFIX = 'spiffe://magnet.local/';
const CURVE = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

/**
 * Directory holding the dev:all TLS material. dev:all keeps its own directory so host-owned 0600
 * keys never collide with the uid-65532 Compose material.
 * @param {string} composeDir - deploy/compose directory the path is relative to.
 * @returns {string} absolute directory.
 */
export function resolveTlsDir(composeDir) {
  return resolve(composeDir, DEV_ALL_TLS_DIR);
}

/**
 * The service's mTLS declaration: `mtls`, else the Compose-only `compose.tls`.
 * @param {any} svc - manifest service.
 * @returns {{prefix: string, mountPath: string} | undefined} the declaration.
 */
export function tlsSpec(svc) {
  return svc.mtls ?? svc.compose?.tls;
}

/**
 * The service's secret files: `secretFiles`, then the Compose-only `compose.secretFiles`.
 * @param {any} svc - manifest service.
 * @returns {{mountPath: string, keys: string[]}[]} the entries.
 */
export function secretFilesOf(svc) {
  return [...(svc.secretFiles ?? []), ...(svc.compose?.secretFiles ?? [])];
}

/**
 * File basenames for a service's mTLS env entries (cert, key, CA bundle order). The CA bundle is
 * `<prefix>_TLS_BUNDLE`, or `<prefix>_TLS_CA` for services that name it that way.
 * @param {any} svc - manifest service.
 * @returns {string[]} basenames; empty when the service declares no mTLS.
 */
function mtlsFiles(svc) {
  const spec = tlsSpec(svc);
  if (!spec) return [];
  const env = { ...svc.env, ...svc.compose?.env };
  const key = (suffix) => env[`${spec.prefix}_TLS_${suffix}`];
  const names = [key('CERT'), key('KEY'), key('BUNDLE') || key('CA')];
  if (names.some((value) => !value)) {
    throw new Error(`${svc.name}: env must define ${spec.prefix}_TLS_CERT/KEY/BUNDLE (or CA)`);
  }
  return names.map((value) => basename(value));
}

/**
 * Expected TLS material per manifest service.
 * @param {any} manifest - parsed deploy/services.yaml.
 * @returns {{name: string, files: string[], secretDirs: {dir: string, keys: string[]}[]}[]} targets.
 */
export function tlsTargets(manifest) {
  return (manifest.services ?? [])
    .filter((svc) => tlsSpec(svc) || secretFilesOf(svc).length > 0)
    .map((svc) => ({
      name: svc.name,
      files: mtlsFiles(svc),
      secretDirs: secretFilesOf(svc).map((file) => ({
        dir: basename(file.mountPath),
        keys: [...file.keys],
      })),
    }));
}

/**
 * Absolute paths a target is expected to contain.
 * @param {string} tlsDir - TLS directory.
 * @param {{name: string, files: string[], secretDirs: {dir: string, keys: string[]}[]}} target - target.
 * @param {boolean} [withVmCa] - include the shared-CA `vm-ca` dir (default true).
 * @returns {string[]} absolute paths.
 */
function expectedPaths(tlsDir, target, withVmCa = true) {
  const base = join(tlsDir, target.name);
  const files = target.files.map((file) => join(base, file));
  const secrets = target.secretDirs
    .filter(({ dir }) => withVmCa || dir !== VM_CA_DIR)
    .flatMap(({ dir, keys }) => keys.map((key) => join(base, dir, key)));
  return [...files, ...secrets];
}

/**
 * Expected per-service files that do not exist.
 * @param {string} tlsDir - TLS directory.
 * @param {{name: string, files: string[], secretDirs: {dir: string, keys: string[]}[]}[]} targets - targets.
 * @returns {string[]} absolute paths of missing files.
 */
export function missingTlsFiles(tlsDir, targets) {
  return targets.flatMap((target) => expectedPaths(tlsDir, target)).filter((p) => !existsSync(p));
}

/**
 * Default openssl runner.
 * @param {string} file - executable.
 * @param {string[]} args - arguments.
 * @returns {Buffer} captured stdout.
 */
function defaultExec(file, args) {
  return execFileSync(file, args, { stdio: 'pipe' });
}

/**
 * Build an openssl runner that reports a missing binary helpfully and never echoes output.
 * @param {Function} exec - (file, args) runner.
 * @param {string} tlsDir - TLS directory (for the error message).
 * @returns {(args: string[]) => void} runner.
 */
function makeOpenssl(exec, tlsDir) {
  return (args) => {
    try {
      exec('openssl', args);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      throw new Error(
        `openssl is required to generate dev TLS material under ${tlsDir} (install openssl, or provide the files yourself)`,
      );
    }
  };
}

/**
 * Create the dev CA.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory.
 * @returns {string[]} created paths relative to tlsDir.
 */
function createCa(openssl, tlsDir) {
  const cert = join(tlsDir, 'ca.crt');
  const key = join(tlsDir, 'ca.key');
  mkdirSync(tlsDir, { recursive: true });
  const req = ['req', '-x509', ...CURVE, '-days', String(VALIDITY_DAYS), '-keyout', key];
  req.push('-out', cert, '-subj', '/CN=magnet-dev-ca');
  req.push('-addext', 'basicConstraints=critical,CA:TRUE');
  req.push('-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  openssl(req);
  chmodSync(key, MODE_PRIVATE);
  chmodSync(cert, MODE_PUBLIC);
  return ['ca.crt', 'ca.key'];
}

/**
 * Generate a leaf key + CA-signed certificate in a temp dir workspace.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory holding the CA.
 * @param {string} name - service name (SAN DNS name).
 * @param {{cert: string, key: string}} out - output paths.
 * @returns {void}
 */
function signLeaf(openssl, tlsDir, name, out) {
  const tmp = mkdtempSync(join(tmpdir(), 'magnet-tls-'));
  try {
    const ext = join(tmp, 'ext.cnf');
    const csr = join(tmp, 'req.csr');
    const san = `subjectAltName=DNS:${name},DNS:localhost,IP:127.0.0.1,URI:${SPIFFE_PREFIX}${name}`;
    const usage = 'extendedKeyUsage=serverAuth,clientAuth\nbasicConstraints=CA:FALSE\n';
    writeFileSync(ext, `${san}\n${usage}`);
    openssl(['req', ...CURVE, '-keyout', out.key, '-out', csr, '-subj', `/CN=${name}`]);
    const sign = ['x509', '-req', '-in', csr, '-CA', join(tlsDir, 'ca.crt')];
    sign.push('-CAkey', join(tlsDir, 'ca.key'), '-CAserial', join(tmp, 'ca.srl'));
    sign.push('-CAcreateserial', '-out', out.cert, '-days', String(VALIDITY_DAYS));
    openssl([...sign, '-extfile', ext]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Issue the cert/key/bundle files of a target.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory.
 * @param {{name: string, files: string[]}} target - target with cert, key, bundle names.
 * @returns {string[]} created paths relative to tlsDir.
 */
function issueLeaf(openssl, tlsDir, target) {
  if (target.files.length === 0) return [];
  const [cert, key, bundle] = target.files.map((file) => join(tlsDir, target.name, file));
  mkdirSync(dirname(cert), { recursive: true });
  signLeaf(openssl, tlsDir, target.name, { cert, key });
  copyFileSync(join(tlsDir, 'ca.crt'), bundle);
  chmodSync(key, MODE_PRIVATE);
  chmodSync(cert, MODE_PUBLIC);
  chmodSync(bundle, MODE_PUBLIC);
  return [cert, key, bundle].map((file) => relative(tlsDir, file));
}

/**
 * Issue an intermediate CA (cert at `certPath`, key beside it as `<stem>.key`) signed by the dev
 * CA. pathlen:0 so it can sign leaves but no further CAs.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory holding the root CA.
 * @param {string} certPath - destination of the `.crt`.
 * @returns {void}
 */
function issueIntermediateCa(openssl, tlsDir, certPath) {
  const keyPath = certPath.replace(/\.crt$/, '.key');
  const tmp = mkdtempSync(join(tmpdir(), 'magnet-tls-'));
  try {
    const ext = join(tmp, 'ext.cnf');
    const csr = join(tmp, 'req.csr');
    const usage = 'keyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n';
    writeFileSync(ext, `basicConstraints=critical,CA:TRUE,pathlen:0\n${usage}`);
    const cn = basename(certPath, '.crt');
    openssl(['req', ...CURVE, '-keyout', keyPath, '-out', csr, '-subj', `/CN=${cn}`]);
    const sign = ['x509', '-req', '-in', csr, '-CA', join(tlsDir, 'ca.crt')];
    sign.push('-CAkey', join(tlsDir, 'ca.key'), '-CAserial', join(tmp, 'ca.srl'));
    sign.push('-CAcreateserial', '-out', certPath, '-days', String(VALIDITY_DAYS));
    openssl([...sign, '-extfile', ext]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  chmodSync(keyPath, MODE_PRIVATE);
  chmodSync(certPath, MODE_PUBLIC);
}

/**
 * Write one secret file (Ed25519 PEM, validity-window JSON, or an intermediate CA `.crt`/`.key`).
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory.
 * @param {string} path - destination.
 * @param {number} now - unix seconds.
 * @returns {void}
 */
function writeSecretFile(openssl, tlsDir, path, now) {
  if (path.endsWith('.crt')) {
    issueIntermediateCa(openssl, tlsDir, path);
  } else if (path.endsWith('.key')) {
    if (!existsSync(path)) throw new Error(`${basename(path)}: list the matching .crt key first`);
  } else if (path.endsWith('.pem')) {
    openssl(['genpkey', '-algorithm', 'ed25519', '-out', path]);
    chmodSync(path, MODE_PRIVATE);
  } else if (path.endsWith('.json')) {
    const notAfter = now + VALIDITY_DAYS * SECONDS_PER_DAY;
    const window = { not_before: now - SECONDS_PER_HOUR, not_after: notAfter };
    writeFileSync(path, `${JSON.stringify(window)}\n`);
    chmodSync(path, MODE_PUBLIC);
  } else {
    throw new Error(
      `unsupported secret file ${basename(path)}: expected .pem, .json, .crt or .key`,
    );
  }
}

/**
 * Create the secret directories of a target.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory.
 * @param {{name: string, secretDirs: {dir: string, keys: string[]}[]}} target - target.
 * @param {number} now - unix seconds.
 * @returns {string[]} created paths relative to tlsDir.
 */
function issueSecretDirs(openssl, tlsDir, target, now) {
  const created = [];
  for (const { dir, keys } of target.secretDirs) {
    if (dir === VM_CA_DIR) continue;
    mkdirSync(join(tlsDir, target.name, dir), { recursive: true });
    for (const key of keys) {
      const path = join(tlsDir, target.name, dir, key);
      writeSecretFile(openssl, tlsDir, path, now);
      created.push(relative(tlsDir, path));
    }
  }
  return created;
}

/**
 * Ensure the CA exists or can be created; throws on a partially provided directory.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory.
 * @param {any[]} targets - all targets.
 * @returns {{hasCa: boolean, created: string[]}} CA state.
 */
function prepareCa(openssl, tlsDir, targets) {
  if (existsSync(join(tlsDir, 'ca.crt')) && existsSync(join(tlsDir, 'ca.key'))) {
    return { hasCa: true, created: [] };
  }
  // vm-ca material is independent of the dev CA, so it never makes the directory "incomplete".
  if (targets.some((target) => expectedPaths(tlsDir, target, false).some((p) => existsSync(p)))) {
    throw new Error(
      `incomplete TLS material in ${tlsDir} and no ca.crt/ca.key to sign the rest; remove the directory to regenerate, or provide every file`,
    );
  }
  return { hasCa: false, created: createCa(openssl, tlsDir) };
}

/**
 * Whether a target lacks any file the dev CA signs or generates (the shared `vm-ca` dir excluded).
 * @param {string} tlsDir - TLS directory.
 * @param {any} target - target.
 * @returns {boolean} true when something is missing.
 */
function missingOwnFiles(tlsDir, target) {
  return expectedPaths(tlsDir, target, false).some((path) => !existsSync(path));
}

/**
 * Names of the targets that own at least one created path.
 * @param {{name: string}[]} targets - all targets.
 * @param {string[]} created - created paths relative to tlsDir.
 * @returns {string[]} service names.
 */
function touchedNames(targets, created) {
  return targets
    .filter((t) => created.some((path) => path.startsWith(`${t.name}/`)))
    .map((t) => t.name);
}

/**
 * Generate missing dev TLS material for the manifest's mTLS / secretFiles services.
 * @param {{manifest: any, tlsDir: string, exec?: Function, now?: () => number}} options - inputs.
 * @returns {{status: 'skipped' | 'generated', dir: string, services: string[], created: string[]}} result.
 */
export function ensureDevTls({
  manifest,
  tlsDir,
  exec = defaultExec,
  now = () => Math.floor(Date.now() / MS_PER_SECOND),
}) {
  const targets = tlsTargets(manifest);
  const skipped = { status: 'skipped', dir: tlsDir, services: [], created: [] };
  if (targets.length === 0 || missingTlsFiles(tlsDir, targets).length === 0) return skipped;
  const openssl = makeOpenssl(exec, tlsDir);
  const { hasCa, created } = prepareCa(openssl, tlsDir, targets);
  const todo = hasCa ? targets.filter((t) => missingOwnFiles(tlsDir, t)) : targets;
  for (const target of todo) {
    created.push(...issueLeaf(openssl, tlsDir, target));
    created.push(...issueSecretDirs(openssl, tlsDir, target, now()));
  }
  created.push(...issueVmCa(openssl, tlsDir, targets));
  return { status: 'generated', dir: tlsDir, services: touchedNames(targets, created), created };
}
