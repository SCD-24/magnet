/**
 * The shared VM CA for dev:all (scripts/dev-all-tls.mjs). A secret dir named `vm-ca` is not filled
 * with per-service intermediates: <tlsDir>/vm-ca/ca.crt + ca.key is created once (self-signed
 * ECDSA P-256, independent of the dev CA) and each service's `vm-ca` dir receives copies of only
 * the keys it lists, so a service listing just `ca.crt` never gets the key.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export const VM_CA_DIR = 'vm-ca';

const VM_CA_CN = 'Magnet agent VM CA';
const VM_CA_VALIDITY_DAYS = 3650;
const VM_CA_FILES = ['ca.crt', 'ca.key'];
const MODE_PRIVATE = 0o600;
const MODE_PUBLIC = 0o644;
const CURVE = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

/**
 * Create the shared VM CA (self-signed ECDSA P-256, PKCS#8 key) unless both files already exist.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory.
 * @returns {string[]} created paths relative to tlsDir.
 */
function ensureVmCa(openssl, tlsDir) {
  const dir = join(tlsDir, VM_CA_DIR);
  const [cert, key] = VM_CA_FILES.map((file) => join(dir, file));
  const missing = [cert, key].filter((path) => !existsSync(path));
  if (missing.length === 0) return [];
  if (missing.length < VM_CA_FILES.length) throw new Error(`incomplete VM CA in ${dir}; remove it`);
  mkdirSync(dir, { recursive: true });
  const req = ['req', '-x509', ...CURVE, '-days', String(VM_CA_VALIDITY_DAYS), '-keyout', key];
  req.push('-out', cert, '-subj', `/CN=${VM_CA_CN}`);
  req.push('-addext', 'basicConstraints=critical,CA:TRUE');
  req.push('-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  openssl(req);
  chmodSync(key, MODE_PRIVATE);
  chmodSync(cert, MODE_PUBLIC);
  return VM_CA_FILES.map((file) => join(VM_CA_DIR, file));
}

/**
 * Fill each target's `vm-ca` dir from the shared VM CA: only the listed keys, only those missing.
 * @param {(args: string[]) => void} openssl - runner.
 * @param {string} tlsDir - TLS directory.
 * @param {{name: string, secretDirs: {dir: string, keys: string[]}[]}[]} targets - all targets.
 * @returns {string[]} created paths relative to tlsDir.
 */
export function issueVmCa(openssl, tlsDir, targets) {
  const dirs = (t) => t.secretDirs.filter(({ dir }) => dir === VM_CA_DIR);
  const wanted = targets.flatMap((t) => dirs(t).map(({ keys }) => ({ name: t.name, keys })));
  if (wanted.length === 0) return [];
  const created = ensureVmCa(openssl, tlsDir);
  for (const { name, keys } of wanted) {
    for (const key of keys) {
      const dest = join(tlsDir, name, VM_CA_DIR, key);
      if (existsSync(dest)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(tlsDir, VM_CA_DIR, key), dest);
      chmodSync(dest, key.endsWith('.key') ? MODE_PRIVATE : MODE_PUBLIC);
      created.push(relative(tlsDir, dest));
    }
  }
  return created;
}
