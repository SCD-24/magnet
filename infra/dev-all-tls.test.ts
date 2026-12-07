import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { buildServiceList } from '../scripts/dev-all-services.mjs';
import {
  DEV_ALL_TLS_DIR,
  ensureDevTls,
  missingTlsFiles,
  resolveTlsDir,
  tlsTargets,
} from '../scripts/dev-all-tls.mjs';

interface ManifestService {
  name: string;
  mtls?: unknown;
  secretFiles?: unknown;
}
interface Manifest {
  services: ManifestService[];
}

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');
const manifest = parse(read('deploy/services.yaml')) as Manifest;
const exampleKeys = [...read('.env.example').matchAll(/^([A-Za-z0-9_]+)=/gm)].map((m) => m[1]);
const composeDir = fileURLToPath(new URL('../deploy/compose', import.meta.url));
const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-tls-test-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const targets = tlsTargets(manifest);
const target = (name: string) => {
  const found = targets.find((t) => t.name === name);
  if (!found) throw new Error(`no target ${name}`);
  return found;
};

/** Relative paths (under the TLS dir) a target should end up with. */
const relativeFiles = (name: string): string[] => {
  const t = target(name);
  return [
    ...t.files.map((file) => join(name, file)),
    ...t.secretDirs.flatMap(({ dir, keys }) => keys.map((key) => join(name, dir, key))),
  ];
};
const allRelative = (): string[] => [
  'ca.crt',
  'ca.key',
  'vm-ca/ca.crt',
  'vm-ca/ca.key',
  ...targets.flatMap((t) => relativeFiles(t.name)),
];

const touch = (path: string, content = 'existing'): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

/** Spy exec: writes dummy content at -out/-keyout paths and records ext files at call time. */
const makeExec = () => {
  const calls: string[][] = [];
  const exts: string[] = [];
  const exec = vi.fn((file: string, args: string[]) => {
    calls.push([file, ...args]);
    args.forEach((arg, index) => {
      if (arg === '-out' || arg === '-keyout') writeFileSync(args[index + 1], 'dummy');
    });
    const extIndex = args.indexOf('-extfile');
    if (args[0] === 'x509' && extIndex >= 0) exts.push(readFileSync(args[extIndex + 1], 'utf8'));
    return Buffer.from('');
  });
  return { exec, calls, exts };
};

const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(allRelative().map((rel) => [rel, readFileSync(join(dir, rel), 'utf8')]));

describe('resolveTlsDir', () => {
  it('is ../../infra/tls/dev-all resolved against composeDir', () => {
    expect(DEV_ALL_TLS_DIR).toBe('../../infra/tls/dev-all');
    expect(resolveTlsDir('/r/deploy/compose')).toBe('/r/infra/tls/dev-all');
  });

  // Docker creates a missing bind-mount source (infra/tls/dev) and its parents as root, which
  // would leave dev:all unable to mkdir infra/tls/dev-all. A tracked file makes checkout create
  // the parent as the checkout user; everything else under it stays ignored.
  it('has its parent directory tracked so the checkout user owns it', () => {
    const repo = fileURLToPath(new URL('..', import.meta.url));
    const parent = dirname(resolveTlsDir(composeDir));
    const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    expect(git('ls-files', '--error-unmatch', join(parent, '.gitkeep')).status).toBe(0);
    expect(git('check-ignore', '-q', join(parent, 'dev-all', 'ca.key')).status).toBe(0);
    expect(git('check-ignore', '-q', join(parent, 'dev', 'ca.key')).status).toBe(0);
  });
});

describe('tlsTargets (real manifest)', () => {
  it('targets exactly the services with mtls or secretFiles', () => {
    const expected = manifest.services
      .filter((s) => s.mtls || s.compose?.tls || s.secretFiles)
      .map((s) => s.name);
    expect(expected.length).toBeGreaterThan(0);
    expect(new Set(targets.map((t) => t.name))).toEqual(new Set(expected));
    expect(targets).toHaveLength(expected.length);
  });

  it('describes policy-guard files and guard-keys secret dir', () => {
    const guard = target('policy-guard');
    expect(guard.files).toEqual(['tls.crt', 'tls.key', 'bundle.pem']);
    expect(guard.secretDirs).toEqual([
      { dir: 'guard-keys', keys: ['current.pem', 'current.json'] },
      { dir: 'guard-root-key', keys: ['root.pem'] },
    ]);
  });

  it('describes egress-proxy with only the vm-ca secret dir', () => {
    const egress = target('egress-proxy');
    expect(egress.files).toEqual(['tls.crt', 'tls.key', 'bundle.pem']);
    expect(egress.secretDirs).toEqual([{ dir: 'vm-ca', keys: ['ca.crt', 'ca.key'] }]);
  });
});

describe('missingTlsFiles', () => {
  it('reports every expected file in an empty dir and none once they exist', () => {
    const dir = tmp();
    const expected = targets.flatMap((t) => relativeFiles(t.name)).map((rel) => join(dir, rel));
    expect(missingTlsFiles(dir, targets).sort()).toEqual([...expected].sort());
    for (const path of expected) touch(path);
    expect(missingTlsFiles(dir, targets)).toEqual([]);
  });
});

describe('ensureDevTls (spy exec)', () => {
  it('skips without calling exec when every file exists', () => {
    const dir = tmp();
    for (const rel of allRelative()) touch(join(dir, rel));
    const before = snapshot(dir);
    const { exec } = makeExec();
    const result = ensureDevTls({ manifest, tlsDir: dir, exec });
    expect(result).toEqual({ status: 'skipped', dir, services: [], created: [] });
    expect(exec).not.toHaveBeenCalled();
    expect(snapshot(dir)).toEqual(before);
  });

  it('generates CA, leaf certs and secret files on an empty dir', () => {
    const dir = tmp();
    const { exec, calls, exts } = makeExec();
    const result = ensureDevTls({ manifest, tlsDir: dir, exec, now: () => 1_700_000_000 });

    expect(result.status).toBe('generated');
    expect(result.dir).toBe(dir);
    expect(result.services).toEqual(targets.map((t) => t.name));
    expect([...result.created].sort()).toEqual([...allRelative()].sort());
    for (const rel of allRelative()) expect(existsSync(join(dir, rel))).toBe(true);

    expect(calls.every(([file]) => file === 'openssl')).toBe(true);
    const caReq = calls.find((c) => c[1] === 'req' && c.includes('-x509'));
    expect(caReq).toBeDefined();
    expect(caReq).toContain('basicConstraints=critical,CA:TRUE');
    expect(caReq?.[caReq.indexOf('-out') + 1]).toBe(join(dir, 'ca.crt'));
    expect(caReq?.[caReq.indexOf('-keyout') + 1]).toBe(join(dir, 'ca.key'));
    // Dev CA plus the independent shared VM CA (vm-ca/ca.crt, vm-ca/ca.key).
    const caReqs = calls.filter((c) => c.includes('-x509') && c[1] === 'req');
    expect(caReqs.map((c) => c[c.indexOf('-out') + 1])).toEqual([
      join(dir, 'ca.crt'),
      join(dir, 'vm-ca', 'ca.crt'),
    ]);

    const signs = calls.filter((c) => c[1] === 'x509' && c[2] === '-req');
    for (const sign of signs) {
      expect(sign[sign.indexOf('-CA') + 1]).toBe(join(dir, 'ca.crt'));
      expect(sign[sign.indexOf('-CAkey') + 1]).toBe(join(dir, 'ca.key'));
    }
    expect(exts).toHaveLength(signs.length);
    // Leaf certs carry a SAN; the other signs issue intermediate CAs (secret `.crt` files).
    const leaves = signs.filter((_, index) => exts[index].includes('subjectAltName'));
    const leafExts = exts.filter((ext) => ext.includes('subjectAltName'));
    expect(leaves).toHaveLength(targets.length);
    leaves.forEach((sign, index) => {
      const name = targets[index].name;
      expect(sign[sign.indexOf('-out') + 1]).toBe(join(dir, name, 'tls.crt'));
      expect(leafExts[index]).toContain('DNS:localhost');
      expect(leafExts[index]).toContain('IP:127.0.0.1');
      expect(leafExts[index]).toContain(`DNS:${name}`);
      expect(leafExts[index]).toContain('serverAuth,clientAuth');
    });
    const crts = targets
      .flatMap((t) => t.secretDirs.filter((d) => d.dir !== 'vm-ca').flatMap((d) => d.keys))
      .filter((k) => k.endsWith('.crt'));
    expect(signs.length - leaves.length).toBe(crts.length);

    const pems = calls.filter((c) => c[1] === 'genpkey');
    expect(pems).toHaveLength(2);
    for (const pem of pems) expect(pem).toContain('ed25519');
    expect(pems.map((p) => p[p.indexOf('-out') + 1]).sort()).toEqual([
      join(dir, 'policy-guard', 'guard-keys', 'current.pem'),
      join(dir, 'policy-guard', 'guard-root-key', 'root.pem'),
    ]);
    const json = JSON.parse(
      readFileSync(join(dir, 'policy-guard', 'guard-keys', 'current.json'), 'utf8'),
    ) as { not_before: number; not_after: number };
    expect(json.not_before).toBeLessThan(1_700_000_000);
    expect(json.not_after).toBeGreaterThan(1_700_000_000);
  });

  it('regenerates only the target with missing files when a CA exists', () => {
    const dir = tmp();
    for (const rel of allRelative()) touch(join(dir, rel));
    const before = snapshot(dir);
    rmSync(join(dir, 'policy-guard', 'tls.key'));
    const { exec, calls } = makeExec();

    const result = ensureDevTls({ manifest, tlsDir: dir, exec });

    expect(result.status).toBe('generated');
    expect(result.services).toEqual(['policy-guard']);
    expect(result.created).toEqual(relativeFiles('policy-guard'));
    expect(calls.some((c) => c.includes('-x509') && c[1] === 'req')).toBe(false);
    expect(readFileSync(join(dir, 'ca.crt'), 'utf8')).toBe(before['ca.crt']);
    expect(readFileSync(join(dir, 'ca.key'), 'utf8')).toBe(before['ca.key']);
    for (const rel of relativeFiles('egress-proxy')) {
      expect(readFileSync(join(dir, rel), 'utf8')).toBe(before[rel]);
    }
    expect(existsSync(join(dir, 'policy-guard', 'tls.key'))).toBe(true);
  });

  it('throws on a partial dir without a CA and creates nothing', () => {
    const dir = tmp();
    touch(join(dir, 'egress-proxy', 'tls.crt'));
    const { exec } = makeExec();

    expect(() => ensureDevTls({ manifest, tlsDir: dir, exec })).toThrow(/incomplete TLS material/);
    expect(exec).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'ca.crt'))).toBe(false);
    expect(existsSync(join(dir, 'ca.key'))).toBe(false);
    expect(existsSync(join(dir, 'policy-guard'))).toBe(false);
    expect(readdirSync(join(dir, 'egress-proxy'))).toEqual(['tls.crt']);
  });

  it('surfaces a friendly message when openssl is missing', () => {
    const dir = tmp();
    const exec = vi.fn(() => {
      throw Object.assign(new Error('spawn openssl ENOENT'), { code: 'ENOENT' });
    });
    expect(() => ensureDevTls({ manifest, tlsDir: dir, exec })).toThrow(/openssl is required/);
  });
});

const listFiles = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[]).filter((rel) =>
    statSync(join(dir, rel)).isFile(),
  );

const openssl = (...args: string[]) => spawnSync('openssl', args, { encoding: 'utf8' });

describe.skipIf(!hasOpenssl)('ensureDevTls (real openssl)', () => {
  it('generates valid, linked, private and idempotent material', () => {
    const dir = tmp();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const first = ensureDevTls({ manifest, tlsDir: dir });
    expect(first.status).toBe('generated');
    for (const rel of allRelative()) expect(existsSync(join(dir, rel))).toBe(true);

    for (const t of targets.filter((x) => x.files.length > 0)) {
      const crt = join(dir, t.name, 'tls.crt');
      const verify = openssl('verify', '-CAfile', join(dir, 'ca.crt'), crt);
      expect(verify.status, verify.stderr).toBe(0);
      const san = openssl('x509', '-noout', '-ext', 'subjectAltName', '-in', crt);
      expect(san.status, san.stderr).toBe(0);
      expect(san.stdout).toContain('localhost');
      expect(san.stdout).toContain('127.0.0.1');
    }

    const privates = [
      ...listFiles(dir).filter((rel) => rel.endsWith('.key')),
      join('policy-guard', 'guard-keys', 'current.pem'),
      join('policy-guard', 'guard-root-key', 'root.pem'),
    ];
    expect(privates.length).toBeGreaterThan(1);
    for (const rel of privates) expect(statSync(join(dir, rel)).mode & 0o077).toBe(0);

    const pem = join(dir, 'policy-guard', 'guard-keys', 'current.pem');
    expect(openssl('pkey', '-in', pem, '-noout', '-text').stdout).toMatch(/ed25519/i);

    const rootPem = join(dir, 'policy-guard', 'guard-root-key', 'root.pem');
    expect(openssl('pkey', '-in', rootPem, '-noout', '-text').stdout).toMatch(/ed25519/i);
    expect(readFileSync(rootPem, 'utf8')).not.toBe(readFileSync(pem, 'utf8'));

    const window = JSON.parse(
      readFileSync(join(dir, 'policy-guard', 'guard-keys', 'current.json'), 'utf8'),
    ) as { not_before: number; not_after: number };
    expect(window.not_before).toBeLessThanOrEqual(nowSeconds - 120);
    expect(window.not_after).toBeGreaterThan(nowSeconds);

    const before = snapshot(dir);
    const second = ensureDevTls({ manifest, tlsDir: dir });
    expect(second.status).toBe('skipped');
    expect(snapshot(dir)).toEqual(before);
  });

  it('produces every path buildServiceList hands to policy-guard, agent-runtime and egress-proxy', () => {
    const dir = tmp();
    ensureDevTls({ manifest, tlsDir: dir });
    const dotenv: Record<string, string> = Object.fromEntries(
      exampleKeys.map((key) => [key, `${key.toLowerCase()}-value`]),
    );
    const specs = buildServiceList(manifest, dotenv, { composeDir, tlsDir: dir });
    const envOf = (name: string): Record<string, string> => {
      const spec = specs.find((s) => s.name === name);
      if (!spec) throw new Error(`no spec ${name}`);
      return spec.env;
    };
    const guard = envOf('policy-guard');
    const egress = envOf('egress-proxy');
    const runtime = envOf('agent-runtime');
    expect(runtime.GUARD_URL).toBe('https://localhost:4201');
    const paths = [
      runtime.RUNTIME_TLS_CERT,
      runtime.RUNTIME_TLS_KEY,
      runtime.RUNTIME_TLS_CA,
      guard.GUARD_TLS_CERT,
      guard.GUARD_TLS_KEY,
      guard.GUARD_TLS_BUNDLE,
      guard.GUARD_SIGNING_KEY_DIR,
      egress.EGRESS_TLS_CERT,
      egress.EGRESS_TLS_KEY,
      egress.EGRESS_TLS_BUNDLE,
    ];
    for (const path of paths) {
      expect(path, 'env path defined').toBeTruthy();
      expect(path.startsWith(dir)).toBe(true);
      expect(existsSync(path), path).toBe(true);
    }
  });
});
