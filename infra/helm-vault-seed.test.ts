/* eslint-disable max-lines -- the stand-in vault CLI and every helm-seed.sh case share one fixture */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

/**
 * Kubernetes install: infra/vault/helm-seed.sh writes the Vault entries the chart's ExternalSecrets read, with real
 * random values, and never replaces one that exists. A stand-in `vault` CLI keeps its state in files (put replaces a
 * whole secret, patch merges, a missing path fails like KV v2), so the real script runs end to end without a Vault
 * server. The real openssl makes and checks the certificates and keys. Nothing here talks to a real Vault.
 */
// Each case runs the real script, which makes dozens of openssl keys: slower than the 5 s default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const SCRIPT = path('./vault/helm-seed.sh');
const OPERATOR = 'op-token';
const ADDR = 'https://vault.test:8200';

// The stand-in. State under $FAKE_VAULT_DIR: kv/<path>/<key> (one file per key), calls.log (arguments only).
// Flags (empty files): read-denied (every read fails with permission denied), write-denied.
const FAKE_VAULT = `#!/bin/sh
d="$FAKE_VAULT_DIR"
echo "$*" >> "$d/calls.log"
[ "$VAULT_TOKEN" = "${OPERATOR}" ] || { echo "permission denied" >&2; exit 2; }
[ "$1" = kv ] || { echo "unexpected: $*" >&2; exit 3; }
verb="$2"; shift 2
field=""; secret=""; kvs=""
for a in "$@"; do case "$a" in
  -mount=*) [ "\${a#-mount=}" = secret ] || exit 3 ;;
  -field=*) field="\${a#-field=}" ;;
  -*) exit 3 ;;
  *=@*) kvs="$kvs $a" ;;
  *) secret="$a" ;;
esac; done
dir="$d/kv/$secret"
case "$verb" in
  get)
    [ -f "$d/read-denied" ] && { echo "Error reading secret/data/$secret: Code: 403. Errors: * 1 error occurred: * permission denied" >&2; exit 2; }
    [ -d "$dir" ] || { echo "No value found at secret/data/$secret" >&2; exit 2; }
    if [ -n "$field" ]; then
      [ -f "$dir/$field" ] || { echo "Field \\"$field\\" not present in secret" >&2; exit 1; }
      cat "$dir/$field"; echo
    else
      ls "$dir"
    fi ;;
  put | patch)
    [ -f "$d/write-denied" ] && { echo "Code: 403. Errors: * permission denied" >&2; exit 2; }
    if [ "$verb" = patch ]; then
      [ -d "$dir" ] || { echo "No value found at secret/data/$secret" >&2; exit 2; }
    else
      rm -rf "$dir"; mkdir -p "$dir"
    fi
    for kv in $kvs; do
      k="\${kv%%=@*}"; f="\${kv#*=@}"
      [ -f "$f" ] || { echo "no such file $f" >&2; exit 2; }
      cp "$f" "$dir/$k"
    done
    echo "$verb $secret" >> "$d/writes.log" ;;
  *) echo "unexpected: $verb" >&2; exit 3 ;;
esac
`;

let work: string;
let state: string;
let env: Record<string, string>;

const run = (extra: Record<string, string> = {}) =>
  spawnSync('sh', [SCRIPT], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });
const kvPath = (p: string): string => join(state, 'kv', p);
const has = (p: string, key?: string): boolean =>
  key === undefined ? existsSync(kvPath(p)) : existsSync(join(kvPath(p), key));
const get = (p: string, key: string): string => readFileSync(join(kvPath(p), key), 'utf8');
const keysOf = (p: string): string[] =>
  existsSync(kvPath(p)) ? readdirSync(kvPath(p)).sort() : [];
const lines = (file: string): string[] =>
  existsSync(join(state, file))
    ? readFileSync(join(state, file), 'utf8').split('\n').filter(Boolean)
    : [];
/** Every path under kv/, e.g. magnet/platform-api/db. */
const allPaths = (): string[] => {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const full = join(state, 'kv', rel);
    const entries = readdirSync(full, { withFileTypes: true });
    if (entries.some((e) => e.isFile())) out.push(rel);
    for (const e of entries) if (e.isDirectory()) walk(join(rel, e.name));
  };
  if (existsSync(join(state, 'kv'))) walk('');
  return out.map((p) => p.replace(/^\//, '')).sort();
};
const openssl = (args: string[], input?: string) =>
  spawnSync('openssl', args, { encoding: 'utf8', input });

/** Environment that makes every optional credential available, so every path the script can seed is seeded. */
const FULL_ENV = {
  SEED_GENERATE_CA: '1',
  MAGNET_S3_ACCESS_KEY: 'ak-test-1',
  MAGNET_S3_SECRET_KEY: 'sk-test-1',
  SLACK_SIGNING_SECRET: 'slack-sign-1',
  SLACK_BOT_TOKEN: 'xoxb-test-1',
  GITHUB_OAUTH_CLIENT_SECRET: 'gh-secret-1',
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'helm-seed-'));
  state = join(work, 'state');
  mkdirSync(join(state, 'kv', 'magnet', 'postgres', 'admin'), { recursive: true });
  writeFileSync(join(state, 'kv', 'magnet', 'postgres', 'admin', 'password'), 'admin-pw\n');
  mkdirSync(join(work, 'bin'));
  writeFileSync(join(work, 'bin', 'vault'), FAKE_VAULT);
  chmodSync(join(work, 'bin', 'vault'), 0o755);
  env = {
    PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`,
    FAKE_VAULT_DIR: state,
    VAULT_ADDR: ADDR,
    VAULT_TOKEN: OPERATOR,
    TMPDIR: work,
  };
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('what the script seeds matches what the chart reads', () => {
  const manifest = parse(readFileSync(path('../deploy/services.yaml'), 'utf8')) as {
    services: {
      name: string;
      deploy?: { kubernetes?: boolean };
      secretEnv?: Record<string, { path: string; key: string; optional?: boolean }>;
      secretFiles?: { path: string; keys: string[] }[];
    }[];
  };
  const values = parse(readFileSync(path('../deploy/helm/magnet/values.yaml'), 'utf8')) as {
    dbBootstrap: { rolesPath: string };
    migrations: { databaseUrl: { path: string; key: string } };
    services: Record<string, { enabled?: boolean; mtls?: unknown }>;
  };
  /** path -> keys the chart reads, from the manifest and the values (as deploy/ci/seed-vault.sh derives them). */
  const expected = (): Map<string, Set<string>> => {
    const want = new Map<string, Set<string>>();
    const add = (p: string, k: string): void => {
      want.set(p, (want.get(p) ?? new Set()).add(k));
    };
    add(values.migrations.databaseUrl.path, values.migrations.databaseUrl.key);
    for (const s of manifest.services) {
      if (!s.deploy?.kubernetes || values.services[s.name]?.enabled === false) continue;
      for (const ref of Object.values(s.secretEnv ?? {})) if (!ref.optional) add(ref.path, ref.key);
      if (values.services[s.name]?.mtls)
        for (const k of ['tls.crt', 'tls.key', 'bundle.pem']) add(`magnet/${s.name}/tls`, k);
      for (const f of s.secretFiles ?? []) for (const k of f.keys) add(f.path, k);
    }
    return want;
  };
  // The three Vault client tokens are issued by helm-issue-tokens.sh, never by this script.
  const TOKEN_PATHS = [
    'magnet/model-gateway/vault',
    'magnet/oauth-broker/vault',
    'magnet/egress-proxy/vault',
  ];

  it('seeds every path and key of the manifest except the three client tokens', () => {
    const res = run(FULL_ENV);
    expect(res.status, res.stderr).toBe(0);
    for (const [p, keys] of expected()) {
      if (TOKEN_PATHS.includes(p)) {
        expect(has(p), `${p} is the helm-issue-tokens.sh job`).toBe(false);
        continue;
      }
      for (const k of keys) expect(has(p, k), `${p} ${k}`).toBe(true);
    }
  });

  it('seeds the roles every *_DB_PASSWORD of the bootstrap script needs, and the db-bootstrap roles path', () => {
    const res = run(FULL_ENV);
    expect(res.status, res.stderr).toBe(0);
    const init = readFileSync(path('./postgres/init/01-databases.sh'), 'utf8');
    const need = [...new Set(init.match(/[A-Z_]+_DB_PASSWORD/g) ?? [])]
      .map((v) => v.replace(/_DB_PASSWORD$/, '').toLowerCase())
      .sort();
    expect(keysOf(values.dbBootstrap.rolesPath)).toEqual(need);
  });

  it('writes nothing else under magnet/: no entry the chart does not read', () => {
    const res = run(FULL_ENV);
    expect(res.status, res.stderr).toBe(0);
    const read = new Set([...expected().keys(), values.dbBootstrap.rolesPath]);
    const extra = new Set([
      'magnet/keycloak/admin',
      'magnet/temporal/frontend-tls',
      'magnet/temporal/internode-tls',
    ]);
    const unexpected = allPaths().filter(
      (p) =>
        p.startsWith('magnet/') && !read.has(p) && !extra.has(p) && p !== 'magnet/postgres/admin',
    );
    expect(unexpected).toEqual([]);
    expect(lines('writes.log').filter((l) => l.includes('magnet/postgres/admin'))).toEqual([]);
  });
});

describe('generated values', () => {
  it('builds each DSN from the role of the service and the password in the roles entry', () => {
    const res = run({ ...FULL_ENV, PG_HOST: 'pg.test', PG_DSN_PARAMS: 'sslmode=verify-full' });
    expect(res.status, res.stderr).toBe(0);
    const pw = (k: string): string => get('magnet/postgres/roles', k).trim();
    expect(pw('platform_api')).toMatch(/^[0-9a-f]{48}$/);
    expect(get('magnet/platform-api/db', 'database_url')).toBe(
      `postgresql://magnet_platform_api:${pw('platform_api')}@pg.test:5432/magnet?sslmode=verify-full`,
    );
    expect(get('magnet/migrator/db', 'database_url')).toBe(
      `postgresql://magnet:${pw('magnet')}@pg.test:5432/magnet?sslmode=verify-full`,
    );
    expect(get('magnet/agent-runtime/db', 'database_url')).toContain(
      `magnet_runtime:${pw('runtime')}@`,
    );
    const all = [...new Set(['platform_api', 'magnet', 'runtime', 'temporal', 'keycloak'].map(pw))];
    expect(all).toHaveLength(5);
  });

  it('writes a Temporal payload key of the form k1:<base64 of 32 bytes>', () => {
    expect(run(FULL_ENV).status).toBe(0);
    const v = get('magnet/temporal/payload-codec', 'key').trim();
    expect(v).toMatch(/^k1:[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(v.slice(3), 'base64')).toHaveLength(32);
  });

  it('writes the Keycloak admin login with a random password', () => {
    expect(run(FULL_ENV).status).toBe(0);
    expect(get('magnet/keycloak/admin', 'username').trim()).toBe('admin');
    expect(get('magnet/keycloak/admin', 'password').trim()).toMatch(/^[0-9a-f]{48}$/);
  });

  it('writes policy-guard Ed25519 keys in the format keys.rs reads, with a valid window', () => {
    const res = run(FULL_ENV);
    expect(res.status, res.stderr).toBe(0);
    for (const [p, key] of [
      ['magnet/policy-guard/signing-keys', 'current.pem'],
      ['magnet/policy-guard/keyset-root-key', 'root.pem'],
    ] as const) {
      const pem = get(p, key);
      const info = openssl(['pkey', '-noout', '-text'], pem);
      expect(info.stdout, `${p} is Ed25519`).toMatch(/ED25519 Private-Key/);
      // PKCS#8: "-----BEGIN PRIVATE KEY-----", not the traditional "BEGIN ED25519 PRIVATE KEY".
      expect(pem).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    }
    const win = JSON.parse(get('magnet/policy-guard/signing-keys', 'current.json')) as {
      not_before: number;
      not_after: number;
    };
    const now = Math.floor(Date.now() / 1000);
    expect(win.not_before).toBeLessThan(now - 120);
    expect(win.not_after).toBeGreaterThan(now + 86400 * 300);
  });

  it('prints the public key of the key-set root for the agent VM image, matching the stored private key', () => {
    const res = run(FULL_ENV);
    const printed = /KEYSET_ROOT_PUBKEY=([0-9a-f]{64})/.exec(res.stdout)?.[1];
    expect(printed).toBeDefined();
    const der = openssl(
      ['pkey', '-pubout', '-outform', 'DER'],
      get('magnet/policy-guard/keyset-root-key', 'root.pem'),
    );
    // spawnSync with a string encoding mangles DER; ask for hex through a second pass instead.
    const hex = spawnSync(
      'sh',
      ['-c', "openssl pkey -pubout -outform DER | tail -c 32 | od -An -tx1 -v | tr -d ' \\n'"],
      { input: get('magnet/policy-guard/keyset-root-key', 'root.pem'), encoding: 'utf8' },
    ).stdout;
    expect(der.status).toBe(0);
    expect(hex).toBe(printed);
  });

  it('gives egress-proxy the VM CA with its key and computer-runtime the certificate only', () => {
    expect(run(FULL_ENV).status).toBe(0);
    expect(keysOf('magnet/egress-proxy/vm-ca')).toEqual(['ca.crt', 'ca.key']);
    expect(keysOf('magnet/computer-runtime/vm-ca')).toEqual(['ca.crt']);
    expect(get('magnet/computer-runtime/vm-ca', 'ca.crt').trim()).toBe(
      get('magnet/egress-proxy/vm-ca', 'ca.crt').trim(),
    );
    expect(get('magnet/egress-proxy/vm-ca', 'ca.crt')).toContain('BEGIN CERTIFICATE');
  });

  it('seeds only the credentials the environment provides, and lists the rest', () => {
    const res = run({ SEED_GENERATE_CA: '1', MAGNET_S3_ACCESS_KEY: 'ak-only' });
    expect(res.status, res.stderr).toBe(0);
    expect(get('magnet/platform-api/s3', 'access_key').trim()).toBe('ak-only');
    expect(has('magnet/platform-api/s3', 'secret_key')).toBe(false);
    expect(has('magnet/channel-gateway/slack')).toBe(false);
    expect(res.stdout).toContain('magnet/platform-api/s3 key secret_key: set MAGNET_S3_SECRET_KEY');
    expect(res.stdout).toContain(
      'magnet/oauth-broker/github key client_secret: set GITHUB_OAUTH_CLIENT_SECRET',
    );
  });
});

describe('certificates', () => {
  const certText = (pem: string): string => openssl(['x509', '-noout', '-text'], pem).stdout;
  const verify = (ca: string, leaf: string): boolean => {
    writeFileSync(join(work, 'ca.pem'), ca);
    const r = spawnSync(
      'openssl',
      ['verify', '-CAfile', join(work, 'ca.pem'), '-purpose', 'sslserver'],
      {
        input: leaf,
        encoding: 'utf8',
      },
    );
    return r.status === 0;
  };

  it('issues each service a certificate with its SPIFFE id and DNS names, signed by the service CA', () => {
    const res = run({ ...FULL_ENV, MAGNET_NAMESPACE: 'prod' });
    expect(res.status, res.stderr).toBe(0);
    const crt = get('magnet/policy-guard/tls', 'tls.crt');
    const text = certText(crt);
    expect(text).toContain('URI:spiffe://magnet.local/policy-guard');
    expect(text).toContain('DNS:policy-guard.prod.svc.cluster.local');
    expect(text).toMatch(/CA:FALSE/);
    expect(text).toMatch(/TLS Web Client Authentication/);
    expect(verify(get('magnet/policy-guard/tls', 'bundle.pem'), crt)).toBe(true);
    const key = get('magnet/policy-guard/tls', 'tls.key');
    expect(openssl(['pkey', '-pubout'], key).stdout).toBe(
      openssl(['x509', '-noout', '-pubkey'], crt).stdout,
    );
  });

  it('uses SEED_TRUST_DOMAIN in the SPIFFE id (the Temporal authorizer reads the same domain)', () => {
    expect(run({ ...FULL_ENV, SEED_TRUST_DOMAIN: 'corp.test' }).status).toBe(0);
    expect(certText(get('magnet/agent-runtime/tls', 'tls.crt'))).toContain(
      'URI:spiffe://corp.test/agent-runtime',
    );
  });

  it('keeps the service CA key out of magnet/*, where External Secrets reads', () => {
    expect(run(FULL_ENV).status).toBe(0);
    for (const p of allPaths().filter((q) => q.startsWith('magnet/'))) {
      for (const k of keysOf(p)) {
        if (p === 'magnet/egress-proxy/vm-ca' && k === 'ca.key') continue;
        expect(get(p, k), `${p} ${k}`).not.toContain(
          get('magnet-ops/seed-ca/services', 'ca.key').trim(),
        );
      }
    }
    expect(has('magnet-ops/seed-ca/services', 'ca.key')).toBe(true);
  });

  it('gives the Temporal internode its own CA, which does not trust the service CA', () => {
    expect(run(FULL_ENV).status).toBe(0);
    const internodeCa = get('magnet/temporal/internode-tls', 'ca.crt');
    const serviceCa = get('magnet/temporal/frontend-tls', 'ca.crt');
    expect(internodeCa).not.toBe(serviceCa);
    expect(serviceCa.trim()).toBe(get('magnet/policy-guard/tls', 'bundle.pem').trim());
    expect(certText(get('magnet/temporal/internode-tls', 'tls.crt'))).toContain(
      'DNS:temporal-internode',
    );
    expect(certText(get('magnet/temporal/frontend-tls', 'tls.crt'))).toContain(
      'DNS:temporal-frontend',
    );
    // A service certificate is not valid against the internode CA.
    expect(verify(internodeCa, get('magnet/policy-guard/tls', 'tls.crt'))).toBe(false);
    expect(verify(internodeCa, get('magnet/temporal/internode-tls', 'tls.crt'))).toBe(true);
  });

  it('seeds again after the Temporal internode entry is deleted while its CA is kept', () => {
    expect(run(FULL_ENV).status).toBe(0);
    const caBefore = get('magnet-ops/seed-ca/temporal-internode', 'ca.crt');
    const keyBefore = get('magnet-ops/seed-ca/temporal-internode', 'ca.key');
    const certBefore = get('magnet/temporal/internode-tls', 'tls.crt');
    rmSync(kvPath('magnet/temporal/internode-tls'), { recursive: true });
    const res = run(FULL_ENV);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('seeded secret/magnet/temporal/internode-tls');
    expect(keysOf('magnet/temporal/internode-tls')).toEqual(['ca.crt', 'tls.crt', 'tls.key']);
    expect(get('magnet-ops/seed-ca/temporal-internode', 'ca.crt')).toBe(caBefore);
    expect(get('magnet-ops/seed-ca/temporal-internode', 'ca.key')).toBe(keyBefore);
    expect(get('magnet/temporal/internode-tls', 'ca.crt').trim()).toBe(caBefore.trim());
    expect(get('magnet/temporal/internode-tls', 'tls.crt')).not.toBe(certBefore);
    expect(verify(caBefore, get('magnet/temporal/internode-tls', 'tls.crt'))).toBe(true);
  });

  it('writes the recreated internode entry with put, not patch, although its CA entry exists', () => {
    expect(run(FULL_ENV).status).toBe(0);
    rmSync(kvPath('magnet/temporal/internode-tls'), { recursive: true });
    rmSync(join(state, 'writes.log'));
    expect(run(FULL_ENV).status).toBe(0);
    expect(lines('writes.log')).toEqual(['put magnet/temporal/internode-tls']);
  });

  it('uses the CA of SEED_CA_CERT and never stores its key', () => {
    const ca = join(work, 'my-ca');
    openssl([
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '30',
      '-keyout',
      `${ca}.key`,
      '-out',
      `${ca}.crt`,
      '-subj',
      '/CN=mine',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ]);
    const res = run({ SEED_CA_CERT: `${ca}.crt`, SEED_CA_KEY: `${ca}.key` });
    expect(res.status, res.stderr).toBe(0);
    expect(get('magnet/agent-worker/tls', 'bundle.pem')).toBe(readFileSync(`${ca}.crt`, 'utf8'));
    expect(has('magnet-ops/seed-ca/services')).toBe(false);
    expect(
      verify(readFileSync(`${ca}.crt`, 'utf8'), get('magnet/agent-worker/tls', 'tls.crt')),
    ).toBe(true);
    const keyText = readFileSync(`${ca}.key`, 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith('-----'))
      .join('');
    for (const p of allPaths()) for (const k of keysOf(p)) expect(get(p, k)).not.toContain(keyText);
  });

  it('refuses a SEED_CA_KEY that does not belong to the certificate, before writing anything', () => {
    const mk = (n: string): void => {
      openssl([
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '30',
        '-keyout',
        join(work, `${n}.key`),
        '-out',
        join(work, `${n}.crt`),
        '-subj',
        `/CN=${n}`,
        '-addext',
        'basicConstraints=critical,CA:TRUE',
      ]);
    };
    mk('a');
    mk('b');
    const res = run({ SEED_CA_CERT: join(work, 'a.crt'), SEED_CA_KEY: join(work, 'b.key') });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('does not belong');
    expect(lines('writes.log')).toEqual([]);
  });

  it('refuses a SEED_CA_CERT that is not a CA, before writing anything', () => {
    const leafKey = join(work, 'leaf.key');
    const leafCrt = join(work, 'leaf.crt');
    openssl([
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '30',
      '-keyout',
      leafKey,
      '-out',
      leafCrt,
      '-subj',
      '/CN=leaf',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
    ]);
    const res = run({ SEED_CA_CERT: leafCrt, SEED_CA_KEY: leafKey });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not a CA certificate');
    expect(lines('writes.log')).toEqual([]);
  });

  it('without a CA it skips the service and frontend certificates, lists them, and still seeds the rest', () => {
    const res = run();
    expect(res.status, res.stderr).toBe(0);
    expect(has('magnet/platform-api/tls')).toBe(false);
    expect(has('magnet/temporal/frontend-tls')).toBe(false);
    expect(has('magnet/temporal/internode-tls', 'tls.crt')).toBe(true);
    expect(has('magnet/platform-api/db', 'database_url')).toBe(true);
    expect(res.stdout).toContain('no CA. Set SEED_CA_CERT and SEED_CA_KEY, or SEED_GENERATE_CA=1');
  });
});

describe('reruns and safety', () => {
  const snapshot = (): Record<string, string> =>
    Object.fromEntries(allPaths().flatMap((p) => keysOf(p).map((k) => [`${p}#${k}`, get(p, k)])));

  it('a second run writes nothing and changes no value', () => {
    expect(run(FULL_ENV).status).toBe(0);
    const before = snapshot();
    const writes = lines('writes.log').length;
    const second = run(FULL_ENV);
    expect(second.status, second.stderr).toBe(0);
    expect(lines('writes.log')).toHaveLength(writes);
    expect(snapshot()).toEqual(before);
    expect(second.stdout).toMatch(/done: 0 written, \d+ already present/);
  });

  it('never replaces a value that is already in Vault, and builds the DSN from the existing password', () => {
    mkdirSync(kvPath('magnet/postgres/roles'), { recursive: true });
    writeFileSync(join(kvPath('magnet/postgres/roles'), 'platform_api'), 'existingpw\n');
    const res = run(FULL_ENV);
    expect(res.status, res.stderr).toBe(0);
    expect(get('magnet/postgres/roles', 'platform_api')).toBe('existingpw\n');
    expect(get('magnet/platform-api/db', 'database_url')).toContain(
      'magnet_platform_api:existingpw@',
    );
    expect(keysOf('magnet/postgres/roles')).toContain('keycloak');
  });

  it('stops without writing a half when an entry has only some of its keys', () => {
    mkdirSync(kvPath('magnet/platform-api/tls'), { recursive: true });
    writeFileSync(join(kvPath('magnet/platform-api/tls'), 'tls.crt'), 'x\n');
    const res = run(FULL_ENV);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('holds only part of its keys');
    expect(has('magnet/platform-api/tls', 'tls.key')).toBe(false);
  });

  it('refuses before any write when the Postgres admin entry is missing', () => {
    rmSync(kvPath('magnet/postgres/admin'), { recursive: true });
    const res = run(FULL_ENV);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('magnet/postgres/admin is missing');
    expect(lines('writes.log')).toEqual([]);
  });

  it('a permission error on read stops the run and is never taken for an empty entry', () => {
    writeFileSync(join(state, 'read-denied'), '');
    const res = run(FULL_ENV);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('cannot read');
    expect(lines('writes.log')).toEqual([]);
  });

  it('a failed write stops the run', () => {
    writeFileSync(join(state, 'write-denied'), '');
    const res = run(FULL_ENV);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/writing secret\/magnet\/\S+ failed/);
  });

  it('refuses plain http outside loopback and an operator typo, before any Vault call', () => {
    for (const extra of [
      { VAULT_ADDR: 'http://vault.test:8200' },
      { SEED_CERT_DAYS: 'ten' },
      { MAGNET_NAMESPACE: 'Bad_NS' },
      { PG_HOST: 'host;rm' },
      { PG_DSN_PARAMS: 'a b' },
      { SEED_CA_CERT: join(work, 'missing.crt') },
    ]) {
      const res = run(extra);
      expect(res.status, JSON.stringify(extra)).not.toBe(0);
      expect(res.stderr, JSON.stringify(extra)).toContain('nothing was changed');
    }
    expect(existsSync(join(state, 'calls.log'))).toBe(false);
  });

  it('refuses a newline in a checked value, before any Vault call (grep matches line by line)', () => {
    for (const extra of [
      { MAGNET_NAMESPACE: 'magnet\nBAD NS!' },
      { MAGNET_NAMESPACE: 'magnet\n' },
      { PG_HOST: 'db.test\nevil' },
      { PG_DSN_PARAMS: 'sslmode=require\nx y' },
      { PG_DSN_PARAMS: 'sslmode=require\n' },
      { SEED_TRUST_DOMAIN: 'magnet.local\nbasicConstraints=critical,CA:TRUE' },
    ]) {
      const res = run(extra);
      expect(res.status, JSON.stringify(extra)).toBe(1);
      expect(res.stderr, JSON.stringify(extra)).toContain('must be one line each');
      expect(res.stderr, JSON.stringify(extra)).toContain('nothing was changed');
    }
    expect(existsSync(join(state, 'calls.log'))).toBe(false);
  });

  it('refuses a day count that is not plain digits, before any Vault call (a trailing newline included)', () => {
    const bad = [
      '30\n',
      '30\nabc',
      '\n30',
      '30\n\n',
      '0',
      '007',
      '1234567',
      '-5',
      '+5',
      '3.5',
      ' 30',
      '3 0',
      '0x10',
      '\u0663',
    ];
    for (const name of ['SEED_CERT_DAYS', 'SEED_CA_DAYS', 'SEED_SIGNING_KEY_DAYS']) {
      for (const value of bad) {
        const res = run({ ...FULL_ENV, [name]: value });
        const label = `${name}=${JSON.stringify(value)}`;
        expect(res.status, label).toBe(1);
        expect(res.stderr, label).toContain('plain digits');
        expect(res.stderr, label).toContain('nothing was changed');
        expect(existsSync(join(state, 'calls.log')), label).toBe(false);
        expect(existsSync(join(state, 'writes.log')), label).toBe(false);
      }
    }
  });

  it('checks all three day counts before it writes: one bad value among good ones changes nothing', () => {
    const res = run({
      ...FULL_ENV,
      SEED_CERT_DAYS: '30',
      SEED_CA_DAYS: '60',
      SEED_SIGNING_KEY_DAYS: '90\n',
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('nothing was changed');
    expect(allPaths()).toEqual(['magnet/postgres/admin']);
    expect(lines('writes.log')).toEqual([]);
  });

  it('accepts plain digit day counts and uses them', () => {
    const res = run({
      ...FULL_ENV,
      SEED_CERT_DAYS: '30',
      SEED_CA_DAYS: '60',
      SEED_SIGNING_KEY_DAYS: '90',
    });
    expect(res.status, res.stderr).toBe(0);
    const window = JSON.parse(get('magnet/policy-guard/signing-keys', 'current.json')) as {
      not_before: number;
      not_after: number;
    };
    expect(window.not_after - window.not_before).toBe(3600 + 90 * 86400);
  });

  it('accepts a loopback http address (port-forward)', () => {
    expect(run({ VAULT_ADDR: 'http://127.0.0.1:8200', SEED_GENERATE_CA: '1' }).status).toBe(0);
  });

  it('prints no secret value, and passes none on a command line', () => {
    const res = run(FULL_ENV);
    expect(res.status, res.stderr).toBe(0);
    const secrets: string[] = [];
    for (const p of allPaths().filter(
      (q) => q.startsWith('magnet/') || q.startsWith('magnet-ops/'),
    )) {
      for (const k of keysOf(p)) {
        if (p === 'magnet/postgres/admin') continue;
        const v = get(p, k).trim();
        if (v.length >= 8)
          secrets.push(v, ...v.split('\n').filter((l) => l.length >= 16 && !l.startsWith('-----')));
      }
    }
    expect(secrets.length).toBeGreaterThan(40);
    const seen = `${res.stdout}\n${res.stderr}\n${readFileSync(join(state, 'calls.log'), 'utf8')}`;
    for (const s of [...secrets, ...Object.values(FULL_ENV).filter((v) => v.length >= 8)]) {
      expect(seen.includes(s), `a value leaked: ${s.slice(0, 6)}...`).toBe(false);
    }
  });

  it('never calls the vault CLI with anything but kv get, kv put and kv patch', () => {
    expect(run(FULL_ENV).status).toBe(0);
    for (const c of lines('calls.log')) expect(c).toMatch(/^kv (get|put|patch) -mount=secret /);
  });

  it('leaves no temporary files behind', () => {
    expect(run(FULL_ENV).status).toBe(0);
    expect(readdirSync(work).filter((f) => f.startsWith('tmp.'))).toEqual([]);
  });
});
