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

export function resolveTlsDir(composeDir) {
  return resolve(composeDir, DEV_ALL_TLS_DIR);
}

export function tlsSpec(svc) {
  return svc.mtls ?? svc.compose?.tls;
}

export function secretFilesOf(svc) {
  return [...(svc.secretFiles ?? []), ...(svc.compose?.secretFiles ?? [])];
}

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

function expectedPaths(tlsDir, target, withVmCa = true) {
  const base = join(tlsDir, target.name);
  const files = target.files.map((file) => join(base, file));
  const secrets = target.secretDirs
    .filter(({ dir }) => withVmCa || dir !== VM_CA_DIR)
    .flatMap(({ dir, keys }) => keys.map((key) => join(base, dir, key)));
  return [...files, ...secrets];
}

export function missingTlsFiles(tlsDir, targets) {
  return targets.flatMap((target) => expectedPaths(tlsDir, target)).filter((p) => !existsSync(p));
}

function defaultExec(file, args) {
  return execFileSync(file, args, { stdio: 'pipe' });
}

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

function prepareCa(openssl, tlsDir, targets) {
  if (existsSync(join(tlsDir, 'ca.crt')) && existsSync(join(tlsDir, 'ca.key'))) {
    return { hasCa: true, created: [] };
  }
  if (targets.some((target) => expectedPaths(tlsDir, target, false).some((p) => existsSync(p)))) {
    throw new Error(
      `incomplete TLS material in ${tlsDir} and no ca.crt/ca.key to sign the rest; remove the directory to regenerate, or provide every file`,
    );
  }
  return { hasCa: false, created: createCa(openssl, tlsDir) };
}

function missingOwnFiles(tlsDir, target) {
  return expectedPaths(tlsDir, target, false).some((path) => !existsSync(path));
}

function touchedNames(targets, created) {
  return targets
    .filter((t) => created.some((path) => path.startsWith(`${t.name}/`)))
    .map((t) => t.name);
}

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
