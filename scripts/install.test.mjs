import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { fakeUpstream, freePort, request } from './proxy-harness.mjs';

// deploy/install.sh, deploy/proxy/proxy-guard.sh and deploy/acceptance.sh (#1020, S4). Docker is never
// run: install.sh is used with --render-only and --verify, which touch only files. The acceptance script
// runs against a real Caddy (CADDY_BIN, else `caddy`) in front of fake upstreams. Nothing here proves
// Docker, TLS, ACME or Keycloak behaviour.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const DOMAIN = 'magnet.example.com';

const tmpDirs = [];
/** A scratch copy of the files install.sh reads, so tests never touch the repository. */
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-install-'));
  tmpDirs.push(dir);
  mkdirSync(join(dir, 'deploy'), { recursive: true });
  mkdirSync(join(dir, 'infra/keycloak'), { recursive: true });
  cpSync(join(root, 'deploy/install.sh'), join(dir, 'deploy/install.sh'));
  cpSync(join(root, 'deploy/env-gen.sh'), join(dir, 'deploy/env-gen.sh'));
  cpSync(
    join(root, 'infra/keycloak/magnet-realm.json'),
    join(dir, 'infra/keycloak/magnet-realm.json'),
  );
  return dir;
}
const install = (dir, ...args) =>
  spawnSync('bash', [join(dir, 'deploy/install.sh'), ...args], { encoding: 'utf8' });
const envMap = (dir) =>
  Object.fromEntries(
    readFileSync(join(dir, '.env'), 'utf8')
      .split('\n')
      .filter((l) => /^[A-Z_0-9]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
const realmPath = (dir) => join(dir, 'deploy/rendered/realm/magnet-realm.json');

after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

describe('install.sh --domain validation', () => {
  const bad = [
    '',
    'localhost',
    'Magnet.Example.com',
    'https://magnet.example.com',
    'magnet.example.com:8443',
    'magnet.example.com/path',
    '*.example.com',
    'magnet.example.com.',
    'magnet_x.example.com',
    '10.0.0.1',
    'a b.example.com',
    'magnet.example.com\nMAGNET_X=1',
    'magnet.example.com;rm',
    '-a.example.com',
    'a-.example.com',
    '$(id).example.com',
    '"a".example.com',
  ];
  for (const d of bad)
    test(`refuses ${JSON.stringify(d)} and writes nothing`, () => {
      const dir = makeRepo();
      const r = install(dir, '--render-only', '--domain', d);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /--domain/);
      assert.throws(() => statSync(join(dir, '.env')));
      assert.throws(() => statSync(join(dir, 'deploy/rendered')));
    });

  for (const d of ['magnet.example.com', 'a.io', 'my-magnet.sub.example.co.uk', 'x1.example.com']) {
    test(`accepts ${d}`, () => {
      const dir = makeRepo();
      const r = install(dir, '--render-only', '--domain', d);
      assert.equal(r.status, 0, r.stderr);
    });
  }

  test('a missing --domain is refused', () => {
    const r = install(makeRepo(), '--render-only');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--domain is required/);
  });
});

describe('install.sh supported-system check (#1020)', () => {
  /**
   * Runs the real install (not --render-only) with a fake os-release and, when given, a fake `uname -m`.
   * With `failingDocker`, a fake `docker` that always fails is first on PATH, so the run does not depend on
   * whether the host has a working Docker.
   */
  function preflight(osRelease, arch, failingDocker = false) {
    const dir = makeRepo();
    const file = join(dir, 'os-release');
    if (osRelease !== null) writeFileSync(file, osRelease);
    const env = { ...process.env, MAGNET_OS_RELEASE_FILE: file };
    if (arch) {
      mkdirSync(join(dir, 'bin'));
      writeFileSync(join(dir, 'bin/uname'), `#!/bin/sh\necho ${arch}\n`, { mode: 0o755 });
      if (failingDocker)
        writeFileSync(join(dir, 'bin/docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      env.PATH = `${join(dir, 'bin')}:${process.env.PATH}`;
    }
    const r = spawnSync('bash', [join(dir, 'deploy/install.sh'), '--domain', DOMAIN], {
      encoding: 'utf8',
      env,
    });
    return { dir, r };
  }
  const NOT_SUPPORTED = /not supported/;

  for (const [id, ver] of [
    ['debian', '12'],
    ['debian', '13'],
    ['ubuntu', '22.04'],
    ['ubuntu', '24.04'],
  ])
    test(`${id} ${ver} on x86-64 passes the system check (the run goes on to the Docker check)`, () => {
      const { r } = preflight(`ID=${id}\nVERSION_ID="${ver}"\n`, 'x86_64', true);
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.stderr, NOT_SUPPORTED);
      assert.doesNotMatch(r.stderr, /only x86-64/);
      assert.match(r.stderr, /docker is not installed|cannot use it/);
    });

  for (const [id, ver] of [
    ['debian', '11'],
    ['ubuntu', '20.04'],
    ['ubuntu', '25.10'],
    ['fedora', '40'],
    ['alpine', '3.20'],
  ])
    test(`${id} ${ver} is refused before Docker is looked at, and nothing is written`, () => {
      const { dir, r } = preflight(`ID=${id}\nVERSION_ID="${ver}"\n`, 'x86_64');
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, NOT_SUPPORTED);
      assert.match(r.stderr, new RegExp(`'${id} ${ver.replace('.', '\\.')}'`));
      assert.doesNotMatch(r.stderr, /docker is not installed|cannot use it/);
      assert.throws(() => statSync(join(dir, '.env')));
    });

  test('a non-x86-64 machine is refused with its architecture', () => {
    const { r } = preflight('ID=ubuntu\nVERSION_ID="24.04"\n', 'aarch64');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /'aarch64'; only x86-64/);
  });

  test('a missing os-release is refused, not treated as supported', () => {
    const { r } = preflight(null, 'x86_64');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /cannot read .*os-release/);
  });

  test('an os-release with no ID is refused as unknown', () => {
    const { r } = preflight('NAME="Mystery"\n', 'x86_64');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /'unknown unknown'/);
  });

  test('os-release is read as text and never run', () => {
    const { dir, r } = preflight(
      'ID=ubuntu\nVERSION_ID="24.04"\n$(touch PWNED)\nID=`touch PWNED2`\n',
      'x86_64',
    );
    assert.notEqual(r.status, 0);
    assert.throws(() => statSync(join(dir, 'PWNED')));
    assert.throws(() => statSync(join(dir, 'PWNED2')));
  });

  // The list is compared one whole entry at a time: a value that only contains supported entries as text is
  // refused (a substring match would let these through).
  for (const [id, ver] of [
    ['debian:12 debian', '13'],
    ['debian:13 ubuntu', '22.04'],
    ['debian', '12 ubuntu:22.04'],
    ['debian', '1'],
    ['debian', '12.'],
    ['ubuntu', '22'],
    ['ebian', '12'],
    ['debian', '12 debian:13'],
  ])
    test(`'${id}' '${ver}' is not a supported system (exact match, not substring)`, () => {
      const { r } = preflight(`ID="${id}"\nVERSION_ID="${ver}"\n`, 'x86_64');
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /not supported/);
      assert.doesNotMatch(r.stderr, /docker is not installed|cannot use it/);
    });

  // --verify and --render-realm only read and write files, like --render-only: neither looks at the system.
  for (const [name, osRelease] of [
    ['an unsupported system', 'ID=fedora\nVERSION_ID="40"\n'],
    ['a missing os-release', null],
  ])
    test(`--verify and --render-realm skip the system check on ${name}`, () => {
      const dir = makeRepo();
      assert.equal(install(dir, '--render-only', '--domain', DOMAIN).status, 0);
      const file = join(dir, 'os-release');
      if (osRelease !== null) writeFileSync(file, osRelease);
      const env = { ...process.env, MAGNET_OS_RELEASE_FILE: file };
      const run = (...args) =>
        spawnSync('bash', [join(dir, 'deploy/install.sh'), ...args], { encoding: 'utf8', env });
      for (const args of [['--verify', '--domain', DOMAIN], ['--verify'], ['--render-realm']]) {
        const r = run(...args);
        assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
        assert.doesNotMatch(r.stderr, /not supported|cannot read/);
      }
    });

  test('--render-only skips the system check (it only writes files)', () => {
    const dir = makeRepo();
    const r = spawnSync(
      'bash',
      [join(dir, 'deploy/install.sh'), '--render-only', '--domain', DOMAIN],
      {
        encoding: 'utf8',
        env: { ...process.env, MAGNET_OS_RELEASE_FILE: join(dir, 'missing') },
      },
    );
    assert.equal(r.status, 0, r.stderr);
  });
});

describe('install.sh --render-only', () => {
  let dir;
  let res;
  before(() => {
    dir = makeRepo();
    res = install(dir, '--render-only', '--domain', DOMAIN);
  });

  test('succeeds, starts nothing and writes .env with mode 600', () => {
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /nothing started/);
    assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);
  });

  test('derives every public URL from the domain, in one place', () => {
    const e = envMap(dir);
    const auth = `https://auth.${DOMAIN}`;
    assert.equal(e.MAGNET_DOMAIN, DOMAIN);
    assert.equal(e.KC_HOSTNAME, auth);
    assert.equal(e.KC_HOSTNAME_ADMIN, 'http://localhost:8080');
    assert.equal(e.OIDC_ISSUER, `${auth}/realms/magnet`);
    assert.equal(e.VITE_OIDC_ISSUER, e.OIDC_ISSUER);
    assert.equal(e.OIDC_DISCOVERY_URL, e.OIDC_ISSUER);
    assert.equal(e.OIDC_JWKS_URL, `${auth}/realms/magnet/protocol/openid-connect/certs`);
    assert.equal(e.WEB_ORIGIN, `https://${DOMAIN}`);
    assert.equal(e.OAUTH_REDIRECT_URI, `https://${DOMAIN}/oauth/callback`);
    assert.equal(e.VITE_PLATFORM_API_URL, `https://api.${DOMAIN}`);
    assert.equal(e.VITE_PLATFORM_WS_URL, `wss://api.${DOMAIN}`);
    assert.equal(e.VITE_EVENT_INGESTION_URL, `https://events.${DOMAIN}`);
    assert.equal(e.OIDC_ALLOW_INSECURE_HTTP, '');
    assert.equal(e.MAGNET_BIND_ADDR, undefined);
    assert.equal(e.MAGNET_INSECURE_DEV_AUTH, undefined);
  });

  test('generates distinct, non-empty secrets and never a blank required one', () => {
    const e = envMap(dir);
    const secrets = Object.entries(e).filter(
      ([k]) => /(PASSWORD|TOKEN|SECRET|KEY)$/.test(k) && k !== 'VAULT_REVOKE_SHARED_TOKEN',
    );
    assert.ok(secrets.length >= 25, `only ${secrets.length} secrets`);
    for (const [k, v] of secrets) assert.ok(v.length >= 32, `${k} is short or empty`);
    const values = secrets.map(([, v]) => v);
    assert.equal(new Set(values).size, values.length, 'two secrets share a value');
    assert.match(e.TEMPORAL_PAYLOAD_KEY, /^k1:[A-Za-z0-9+/]{43}=$/);
    assert.equal(e.VAULT_REVOKE_SHARED_TOKEN, '1');
  });

  test('sets every variable the Compose files require (:?set in .env) so `up` cannot stop on one', () => {
    const e = envMap(dir);
    const texts = [
      'docker-compose.yml',
      'deploy/compose/services.generated.yml',
      'deploy/compose/proxy.yml',
    ].map(read);
    const required = new Set();
    for (const t of texts) for (const m of t.matchAll(/\$\{([A-Z0-9_]+):\?/g)) required.add(m[1]);
    assert.ok(required.size >= 30);
    const missing = [...required].filter((k) => !e[k]);
    assert.deepEqual(missing, []);
  });

  test('every generated name is a variable the stack knows (no typo that silently does nothing)', () => {
    const known = [
      read('.env.example'),
      read('docker-compose.yml'),
      read('deploy/compose/services.generated.yml'),
      read('deploy/compose/proxy.yml'),
    ].join('\n');
    for (const k of Object.keys(envMap(dir)))
      assert.ok(known.includes(k), `${k} is not used anywhere`);
  });

  test('renders the realm: sign-up off, exact redirect URI, post-logout URI, web origin', () => {
    const realm = JSON.parse(readFileSync(realmPath(dir), 'utf8'));
    assert.equal(realm.registrationAllowed, false);
    const client = realm.clients.find((c) => c.clientId === 'magnet-web');
    assert.deepEqual(client.redirectUris, [`https://${DOMAIN}/callback`]);
    assert.deepEqual(client.webOrigins, [`https://${DOMAIN}`]);
    assert.equal(client.attributes['post.logout.redirect.uris'], `https://${DOMAIN}`);
    assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
    assert.doesNotMatch(readFileSync(realmPath(dir), 'utf8'), /localhost|\*/);
  });

  test('changes nothing else in the realm and leaves the tracked template alone', () => {
    const before = JSON.parse(read('infra/keycloak/magnet-realm.json'));
    const after = JSON.parse(readFileSync(realmPath(dir), 'utf8'));
    before.registrationAllowed = false;
    const c = before.clients.find((x) => x.clientId === 'magnet-web');
    c.redirectUris = [`https://${DOMAIN}/callback`];
    c.webOrigins = [`https://${DOMAIN}`];
    c.attributes['post.logout.redirect.uris'] = `https://${DOMAIN}`;
    assert.deepEqual(after, before);
    assert.equal(
      readFileSync(join(dir, 'infra/keycloak/magnet-realm.json'), 'utf8'),
      read('infra/keycloak/magnet-realm.json'),
    );
  });

  test('the web client redirect path is the one the SPA uses', () => {
    assert.match(read('apps/web-app/src/auth.ts'), /CALLBACK_PATH = '\/callback'/);
  });

  test('never overwrites an existing .env', () => {
    const before = readFileSync(join(dir, '.env'), 'utf8');
    const r = install(dir, '--render-only', '--domain', DOMAIN);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /never overwrites/);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), before);
  });

  test('two installs get different secrets', () => {
    const other = makeRepo();
    install(other, '--render-only', '--domain', DOMAIN);
    assert.notEqual(envMap(other).POSTGRES_PASSWORD, envMap(dir).POSTGRES_PASSWORD);
  });

  test('--no-kvm adds the fake driver, the default does not', () => {
    assert.equal(envMap(dir).VM_DRIVER, undefined);
    const nk = makeRepo();
    assert.equal(install(nk, '--render-only', '--no-kvm', '--domain', DOMAIN).status, 0);
    assert.equal(envMap(nk).VM_DRIVER, 'fake');
    assert.equal(envMap(nk).COMPUTER_VMS_AVAILABLE, 'false');
  });

  test('a realm template that changed shape is refused, not half rendered', () => {
    const d = makeRepo();
    const p = join(d, 'infra/keycloak/magnet-realm.json');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"registrationAllowed": true,', ''));
    const r = install(d, '--render-only', '--domain', DOMAIN);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /template .* changed/);
  });
});

describe('install.sh --render-realm (after a restore, #1020 S5)', () => {
  test('re-renders the realm from the MAGNET_DOMAIN of an existing .env and passes the gate', () => {
    const d = makeRepo();
    assert.equal(install(d, '--render-only', '--domain', DOMAIN).status, 0);
    const env = readFileSync(join(d, '.env'), 'utf8');
    rmSync(join(d, 'deploy/rendered'), { recursive: true }); // backups do not hold it
    const r = install(d, '--render-realm');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`rendered .* for `));
    assert.equal(install(d, '--verify').status, 0);
    assert.equal(readFileSync(join(d, '.env'), 'utf8'), env, '.env is not touched');
  });

  test('refuses without an .env, with another domain, and with --verify or --render-only', () => {
    const none = install(makeRepo(), '--render-realm');
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /needs the \.env/);
    const d = makeRepo();
    install(d, '--render-only', '--domain', DOMAIN);
    const other = install(d, '--render-realm', '--domain', 'other.example.com');
    assert.notEqual(other.status, 0);
    assert.match(other.stderr, /not the MAGNET_DOMAIN/);
    assert.notEqual(install(d, '--render-realm', '--verify').status, 0);
    assert.notEqual(install(d, '--render-realm', '--render-only').status, 0);
  });

  test('a pre-#1042 .env without MAGNET_REALM_DIR is refused with the value it expects, then passes once the line is added', () => {
    const d = makeRepo();
    assert.equal(install(d, '--render-only', '--domain', DOMAIN).status, 0);
    const p = join(d, '.env');
    const without = readFileSync(p, 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith('MAGNET_REALM_DIR='))
      .join('\n');
    writeFileSync(p, without, { mode: 0o600 });
    const r = install(d, '--render-realm');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /MAGNET_REALM_DIR is '', expected '\.\/deploy\/rendered\/realm'/);
    // The documented fix: one appended line.
    writeFileSync(p, without + 'MAGNET_REALM_DIR=./deploy/rendered/realm\n', { mode: 0o600 });
    const fixed = install(d, '--render-realm');
    assert.equal(fixed.status, 0, fixed.stderr);
  });

  test('refuses a restored .env with a bad domain', () => {
    const d = makeRepo();
    install(d, '--render-only', '--domain', DOMAIN);
    const p = join(d, '.env');
    writeFileSync(p, readFileSync(p, 'utf8').replace(`MAGNET_DOMAIN=`, 'MAGNET_DOMAIN=*.evil'), {
      mode: 0o600,
    });
    assert.notEqual(install(d, '--render-realm').status, 0);
  });
});

describe('install.sh --verify (the gate)', () => {
  const fresh = () => {
    const dir = makeRepo();
    assert.equal(install(dir, '--render-only', '--domain', DOMAIN).status, 0);
    return dir;
  };
  const tamper = (dir, from, to) => {
    const p = realmPath(dir);
    const t = readFileSync(p, 'utf8');
    assert.ok(t.includes(from), from);
    writeFileSync(p, t.replace(from, to));
  };

  test('passes on a fresh render', () => {
    const r = install(fresh(), '--verify', '--domain', DOMAIN);
    assert.equal(r.status, 0, r.stderr);
  });

  test('refuses a different domain with the re-install message (S4 finding 4)', () => {
    const r = install(fresh(), '--verify', '--domain', 'other.example.com');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /new install/);
    assert.match(r.stderr, /issuer/);
  });

  test('refuses open sign-up', () => {
    const d = fresh();
    tamper(d, '"registrationAllowed": false,', '"registrationAllowed": true,');
    const r = install(d, '--verify');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /sign-up/);
  });

  for (const [name, from, to] of [
    ['a wildcard redirect URI', `"https://${DOMAIN}/callback"`, `"https://${DOMAIN}/*"`],
    [
      'a subdomain wildcard redirect URI',
      `"https://${DOMAIN}/callback"`,
      `"https://*.${DOMAIN}/callback"`,
    ],
    ['a localhost redirect URI', `"https://${DOMAIN}/callback"`, '"http://localhost:5173/*"'],
    [
      'an extra redirect URI',
      `["https://${DOMAIN}/callback"]`,
      `["https://${DOMAIN}/callback","https://${DOMAIN}/x"]`,
    ],
    [
      'a wrong web origin',
      `"webOrigins": ["https://${DOMAIN}"]`,
      `"webOrigins": ["https://evil.example"]`,
    ],
    [
      'a wildcard post-logout URI',
      `"post.logout.redirect.uris": "https://${DOMAIN}"`,
      `"post.logout.redirect.uris": "https://${DOMAIN}/*"`,
    ],
  ])
    test(`refuses ${name}`, () => {
      const d = fresh();
      tamper(d, from, to);
      const r = install(d, '--verify');
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stderr, /verify/);
    });

  for (const [name, from, to] of [
    [
      'a second redirectUris on the same line',
      `"redirectUris": ["https://${DOMAIN}/callback"],`,
      `"redirectUris": ["https://${DOMAIN}/callback"], "redirectUris": ["https://evil.example/cb"],`,
    ],
    [
      'a second webOrigins on the same line',
      `"webOrigins": ["https://${DOMAIN}"],`,
      `"webOrigins": ["https://${DOMAIN}"], "webOrigins": ["https://evil.example"],`,
    ],
    [
      'a second post-logout URI on the same line',
      `"post.logout.redirect.uris": "https://${DOMAIN}"`,
      `"post.logout.redirect.uris": "https://${DOMAIN}", "post.logout.redirect.uris": "https://evil.example"`,
    ],
    [
      'a key name written with a \\u escape',
      `"redirectUris": ["https://${DOMAIN}/callback"],`,
      `"redirectUris": ["https://${DOMAIN}/callback"], "redirect\\u0055ris": ["https://evil.example/cb"],`,
    ],
  ])
    test(`refuses ${name} (#1020)`, () => {
      const d = fresh();
      tamper(d, from, to);
      const r = install(d, '--verify');
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stderr, /exactly once|backslash-u/);
    });

  test('refuses a missing realm', () => {
    const d = fresh();
    rmSync(join(d, 'deploy/rendered'), { recursive: true });
    assert.match(install(d, '--verify').stderr, /no rendered realm/);
  });

  test('refuses a loose .env mode', () => {
    const d = fresh();
    spawnSync('chmod', ['644', join(d, '.env')]);
    assert.match(install(d, '--verify').stderr, /mode 644/);
  });

  for (const [k, v, msg] of [
    ['OIDC_ALLOW_INSECURE_HTTP', '1', /OIDC_ALLOW_INSECURE_HTTP/],
    ['MAGNET_BIND_ADDR', '0.0.0.0', /MAGNET_BIND_ADDR/],
    ['MAGNET_INSECURE_DEV_AUTH', '1', /INSECURE_DEV_AUTH/],
    ['OIDC_ISSUER', 'http://localhost:8080/realms/magnet', /OIDC_ISSUER/],
    ['KC_HOSTNAME', 'http://localhost:8080', /KC_HOSTNAME/],
    ['VITE_OIDC_ISSUER', 'https://auth.other.example/realms/magnet', /VITE_OIDC_ISSUER/],
    ['OAUTH_REDIRECT_URI', 'http://localhost:5173/oauth/callback', /OAUTH_REDIRECT_URI/],
  ])
    test(`refuses .env with ${k}=${v}`, () => {
      const d = fresh();
      const p = join(d, '.env');
      const t = readFileSync(p, 'utf8');
      writeFileSync(p, `${t.replace(new RegExp(`^${k}=.*\n`, 'm'), '')}${k}=${v}\n`, {
        mode: 0o600,
      });
      const r = install(d, '--verify');
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, msg);
    });

  // Compose's dotenv accepts these spellings of a key line; --verify must see them as env-gen.sh does (key_line_re).
  for (const [name, line] of [
    ['a plain line', 'MAGNET_FIRST_USER_ADMIN=1'],
    ['an export prefix', 'export MAGNET_FIRST_USER_ADMIN=1'],
    ['blanks around the =', 'MAGNET_FIRST_USER_ADMIN = 1'],
    ['leading blanks and export', '  export  MAGNET_FIRST_USER_ADMIN =1'],
    ['a form feed before the key', '\fMAGNET_FIRST_USER_ADMIN=1'],
    ['a colon (Compose reads KEY: value)', 'MAGNET_FIRST_USER_ADMIN: 1'],
    ['a colon with no blank', 'MAGNET_FIRST_USER_ADMIN:1'],
    ['export, blanks and a colon', ' export MAGNET_FIRST_USER_ADMIN : 1'],
  ])
    test(`refuses .env that sets MAGNET_FIRST_USER_ADMIN with ${name}`, () => {
      const d = fresh();
      const p = join(d, '.env');
      writeFileSync(p, `${readFileSync(p, 'utf8')}${line}\n`, { mode: 0o600 });
      const r = install(d, '--verify');
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /MAGNET_FIRST_USER_ADMIN must be empty/);
    });

  test('refuses to pass an empty-value check when the key pattern cannot be read (a failing env_value is not an empty value)', () => {
    const d = fresh();
    // Redefine key_line_re after env-gen's own, failing only for a key that is checked after the URL checks.
    const p = join(d, 'deploy/env-gen.sh');
    writeFileSync(
      p,
      `${readFileSync(p, 'utf8')}\nkey_line_re() { [ "$1" != MAGNET_BIND_ADDR ] || return 1; printf '^%s=' "$1"; }\n`,
    );
    const r = install(d, '--verify');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /cannot read key_line_re/);
  });

  test('accepts an empty or commented MAGNET_FIRST_USER_ADMIN, and the key as a prefix of another name', () => {
    const d = fresh();
    const p = join(d, '.env');
    writeFileSync(
      p,
      `${readFileSync(p, 'utf8')}# MAGNET_FIRST_USER_ADMIN=1\nMAGNET_FIRST_USER_ADMIN_NOTE=1\nexport MAGNET_FIRST_USER_ADMIN=\nMAGNET_FIRST_USER_ADMIN_NOTE: 1\nexport MAGNET_FIRST_USER_ADMIN:\n`,
      { mode: 0o600 },
    );
    const r = install(d, '--verify');
    assert.equal(r.status, 0, r.stderr);
  });
});

describe('deploy/proxy/proxy-guard.sh (the one-shot that gates the proxy)', () => {
  const guard = (file) =>
    spawnSync('sh', [join(root, 'deploy/proxy/proxy-guard.sh')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, MAGNET_DOMAIN: DOMAIN, MAGNET_REALM_FILE: file },
    });
  const rendered = () => {
    const d = makeRepo();
    install(d, '--render-only', '--domain', DOMAIN);
    return realmPath(d);
  };

  test('passes the rendered realm', () => {
    assert.equal(guard(rendered()).status, 0);
  });

  test('refuses the tracked localhost template (open sign-up)', () => {
    const r = guard(join(root, 'infra/keycloak/magnet-realm.json'));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /proxy-guard/);
  });

  test('refuses a second post-logout URI on another client (#1042 L2)', () => {
    const p = rendered();
    const evil =
      '{ "clientId": "x", "attributes": { "post.logout.redirect.uris": "https://evil.example" } },';
    writeFileSync(p, readFileSync(p, 'utf8').replace('"clients": [', `"clients": [${evil}`));
    assert.match(readFileSync(p, 'utf8'), /evil\.example/);
    const r = guard(p);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /post-logout/);
  });

  // A line-by-line check passes these: the second value sits on the same line as the good one.
  for (const [name, key, from, to, msg] of [
    [
      'a second post-logout URI on the same line',
      'post.logout.redirect.uris',
      `"post.logout.redirect.uris": "https://${DOMAIN}"`,
      `"post.logout.redirect.uris": "https://${DOMAIN}", "post.logout.redirect.uris": "https://evil.example"`,
      /post-logout/,
    ],
    [
      'a second redirectUris on the same line',
      'redirectUris',
      `"redirectUris": ["https://${DOMAIN}/callback"],`,
      `"redirectUris": ["https://${DOMAIN}/callback"], "redirectUris": ["https://evil.example/cb"],`,
      /redirectUris/,
    ],
    [
      'a second webOrigins on the same line',
      'webOrigins',
      `"webOrigins": ["https://${DOMAIN}"],`,
      `"webOrigins": ["https://${DOMAIN}"], "webOrigins": ["https://evil.example"],`,
      /webOrigins/,
    ],
  ])
    test(`refuses ${name} (#1020)`, () => {
      const p = rendered();
      const t = readFileSync(p, 'utf8');
      assert.ok(t.includes(from), `rendered realm has ${key}`);
      writeFileSync(p, t.replace(from, to));
      const r = guard(p);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, msg);
    });

  // A \u escape spells a key name that no grep for the plain name sees; Jackson decodes it (infosec 7209740198).
  for (const [name, from, to] of [
    [
      'a redirectUris key written with a \\u escape',
      `"redirectUris": ["https://${DOMAIN}/callback"],`,
      `"redirectUris": ["https://${DOMAIN}/callback"], "redirect\\u0055ris": ["https://evil.example/cb"],`,
    ],
    [
      'a registrationAllowed key written with a \\u escape',
      '"registrationAllowed": false,',
      '"registrationAllowed": false, "registration\\u0041llowed": true,',
    ],
    [
      'a URL written with a \\u escape',
      `"webOrigins": ["https://${DOMAIN}"],`,
      `"webOrigins": ["https://${DOMAIN}"], "web\\u004frigins": ["*"],`,
    ],
  ])
    test(`refuses ${name} (#1020)`, () => {
      const p = rendered();
      const t = readFileSync(p, 'utf8');
      assert.ok(t.includes(from), from);
      writeFileSync(p, t.replace(from, to));
      assert.ok(readFileSync(p, 'utf8').includes('\\u00'));
      const r = guard(p);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /backslash-u/);
    });

  test('refuses a missing file, sign-up, a wildcard and another domain', () => {
    assert.equal(guard(join(tmpdir(), 'no-such-realm.json')).status, 1);
    for (const [from, to] of [
      ['"registrationAllowed": false,', '"registrationAllowed": true,'],
      [`"https://${DOMAIN}/callback"`, `"https://${DOMAIN}/*"`],
      [`"webOrigins": ["https://${DOMAIN}"]`, '"webOrigins": ["*"]'],
      [`"https://${DOMAIN}/callback"`, '"https://other.example/callback"'],
      // #1042 L2: another post-logout URI, and a duplicate sign-up key written without a space.
      [
        `"post.logout.redirect.uris": "https://${DOMAIN}"`,
        '"post.logout.redirect.uris": "https://evil.example"',
      ],
      [
        `"post.logout.redirect.uris": "https://${DOMAIN}"`,
        `"post.logout.redirect.uris": "https://${DOMAIN}/x"`,
      ],
      [
        '"registrationAllowed": false,',
        '"registrationAllowed": false,\n  "registrationAllowed":true,',
      ],
      [
        '"registrationAllowed": false,',
        '"registrationAllowed": false,\n  "registrationAllowed" :  true,',
      ],
    ]) {
      const p = rendered();
      writeFileSync(p, readFileSync(p, 'utf8').replace(from, to));
      assert.equal(guard(p).status, 1, from);
    }
  });
});

describe('deploy/compose/proxy.yml wiring (static)', () => {
  const overlay = parse(read('deploy/compose/proxy.yml'));
  const base = parse(read('docker-compose.yml'));

  test('the proxy waits for the guard, and has the auth host as a network alias', () => {
    assert.equal(
      overlay.services.proxy.depends_on['proxy-guard'].condition,
      'service_completed_successfully',
    );
    assert.deepEqual(overlay.services.proxy.networks.default.aliases, ['auth.${MAGNET_DOMAIN}']);
  });

  test('Keycloak waits for the guard, so a bad realm is never imported (#1042 L1)', () => {
    assert.equal(
      overlay.services.keycloak.depends_on['proxy-guard'].condition,
      'service_completed_successfully',
    );
  });

  test('Keycloak imports the rendered realm at the path the base file mounts the template', () => {
    const mount = (svc) => svc.volumes.find((v) => v.endsWith(':/opt/keycloak/data/import:ro'));
    assert.ok(mount(base.services.keycloak).startsWith('./infra/keycloak:'));
    assert.ok(mount(overlay.services.keycloak).startsWith('${MAGNET_REALM_DIR:?'));
  });

  test('the guard mounts the same realm directory and its script', () => {
    const g = overlay.services['proxy-guard'];
    assert.ok(
      g.volumes.some((v) => v.startsWith('${MAGNET_REALM_DIR:?') && v.endsWith(':/realm:ro')),
    );
    assert.ok(g.volumes.includes('./deploy/proxy/proxy-guard.sh:/proxy-guard/check.sh:ro'));
    assert.equal(g.restart, 'no');
    assert.match(g.image, /^alpine:/);
  });

  test('the install script is executable and shell syntax is valid', () => {
    for (const f of ['deploy/install.sh', 'deploy/acceptance.sh'])
      assert.equal(spawnSync('bash', ['-n', join(root, f)]).status, 0, f);
    assert.equal(spawnSync('sh', ['-n', join(root, 'deploy/proxy/proxy-guard.sh')]).status, 0);
    for (const f of ['deploy/install.sh', 'deploy/acceptance.sh', 'deploy/proxy/proxy-guard.sh'])
      assert.ok(statSync(join(root, f)).mode & 0o100, `${f} is not executable`);
  });
});

const caddyBin = process.env.CADDY_BIN ?? 'caddy';
const hasCaddy = spawnSync(caddyBin, ['version']).status === 0;
if (!hasCaddy)
  console.warn('WARNING: caddy not installed (set CADDY_BIN), skipping acceptance.sh tests');

/** A fake Keycloak that behaves like the happy path, or like an install with open sign-up. */
function fakeKeycloak(domain, { openSignup }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'text/html') => {
      res.writeHead(code, { 'content-type': type });
      res.end(body);
    };
    if (url.pathname === '/realms/magnet/.well-known/openid-configuration')
      return send(
        200,
        JSON.stringify({ issuer: `http://auth.${domain}/realms/magnet` }),
        'application/json',
      );
    if (url.pathname.endsWith('/registrations'))
      return send(
        200,
        openSignup ? '<input name="password-confirm">' : '<p>Registration not allowed</p>',
      );
    if (url.pathname.endsWith('/protocol/openid-connect/auth')) {
      const ru = url.searchParams.get('redirect_uri');
      return ru === `http://${domain}/callback`
        ? send(302, '')
        : send(400, '<p>Invalid parameter: redirect_uri</p>');
    }
    return send(200, 'ok');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const suite = hasCaddy ? describe : describe.skip;
suite('deploy/acceptance.sh against a real Caddy and fake upstreams', () => {
  const DOM = 'magnet.test';
  const servers = [];
  let caddy;
  let port;
  let kcPort;
  let caddyLog = '';

  const startCaddy = async (openSignup) => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      MAGNET_DOMAIN: DOM,
      MAGNET_SITE_SCHEME: 'http://',
    };
    for (const n of ['web', 'api', 'events']) {
      const s = await fakeUpstream(n);
      servers.push(s);
      env[`MAGNET_${n.toUpperCase()}_UPSTREAM`] = `127.0.0.1:${s.address().port}`;
    }
    const kc = await fakeKeycloak(DOM, { openSignup });
    servers.push(kc);
    kcPort = kc.address().port;
    env.MAGNET_KEYCLOAK_UPSTREAM = `127.0.0.1:${kcPort}`;
    port = await freePort();
    env.MAGNET_HTTP_PORT = String(port);
    caddy = spawn(
      caddyBin,
      ['run', '--config', join(root, 'deploy/proxy/Caddyfile'), '--adapter', 'caddyfile'],
      {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    caddy.stderr.on('data', (c) => (caddyLog += c));
    for (let i = 0; i < 100; i++) {
      try {
        await request(port, DOM, '/');
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error(`caddy did not start:\n${caddyLog}`);
  };
  const stop = async () => {
    caddy?.kill('SIGKILL');
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  };
  // Async on purpose: the fake upstreams live in this process, so a blocking spawnSync would starve them.
  const accept = (domain = DOM) =>
    new Promise((resolve) => {
      const child = spawn('bash', [join(root, 'deploy/acceptance.sh'), '--domain', domain], {
        env: {
          PATH: process.env.PATH,
          MAGNET_ACCEPT_SCHEME: 'http',
          MAGNET_ACCEPT_CONNECT_TO: '127.0.0.1:' + port,
          MAGNET_ACCEPT_SKIP_PORTS: '1',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });

  describe('healthy install', () => {
    before(() => startCaddy(false));
    after(stop);
    test('every check passes, including the encoded-slash and WebSocket ones', async () => {
      const r = await accept();
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /all checks passed/);
      assert.match(r.stdout, /PASS {2}api WebSocket upgrade/);
      assert.match(r.stdout, /PASS {2}auth \/realms\/magnet%2F\.\.%2Fmaster\/ -> 400/);
      assert.match(
        r.stdout,
        /PASS {2}discovery issuer is http:\/\/auth\.magnet\.test\/realms\/magnet/,
      );
    });
    test('rejects a malformed --domain', async () => {
      assert.equal((await accept('https://x')).status, 2);
    });
  });

  describe('install with open sign-up', () => {
    before(() => startCaddy(true));
    after(stop);
    test('fails and says why', async () => {
      const r = await accept();
      assert.equal(r.status, 1);
      assert.match(r.stderr, /FAIL {2}auth registrations shows a registration form/);
    });
  });
});
