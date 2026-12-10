import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// deploy/env-gen.sh: the .env generator. The REAL script runs in a scratch directory; nothing here starts Docker.
// What is proven: the keys it writes, that a second run and an upgrade never change a value that is there, that no
// secret reaches the output, and that the keys match what the Compose files require. Not proven: that Compose
// accepts the file (needs Docker).
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOMAIN = 'magnet.example.com';

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** A scratch directory holding a copy of the script (so ROOT is the scratch dir). */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-envgen-'));
  tmpDirs.push(dir);
  mkdirSync(join(dir, 'deploy'));
  cpSync(join(root, 'deploy/env-gen.sh'), join(dir, 'deploy/env-gen.sh'));
  const file = join(dir, '.env');
  return {
    dir,
    file,
    run: (...args) =>
      spawnSync('bash', [join(dir, 'deploy/env-gen.sh'), ...args], { encoding: 'utf8' }),
    text: () => readFileSync(file, 'utf8'),
    write: (text, mode = 0o600) => {
      writeFileSync(file, text);
      chmodSync(file, mode);
    },
  };
}

/** KEY=VALUE lines of an env text as a Map (the last line of a key wins, like Compose). */
function envMap(text) {
  const m = new Map();
  for (const l of text.split('\n')) {
    const i = l.indexOf('=');
    if (/^[A-Z_0-9]+=/.test(l)) m.set(l.slice(0, i), l.slice(i + 1));
  }
  return m;
}
const SECRET_KEYS = (m) =>
  [...m.keys()].filter(
    (k) => k !== 'VAULT_REVOKE_SHARED_TOKEN' && /PASSWORD$|TOKEN$|_SECRET$|PAYLOAD_KEY$/.test(k),
  );
const mode = (p) => (statSync(p).mode & 0o777).toString(8);

describe('env-gen.sh: a new file', () => {
  test('local mode writes every key with mode 600, URLs on localhost and no empty secret', () => {
    const s = scratch();
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(mode(s.file), '600');
    const m = envMap(s.text());
    assert.equal(m.get('KC_HOSTNAME'), 'http://localhost:8080');
    assert.equal(m.get('OIDC_ISSUER'), 'http://localhost:8080/realms/magnet');
    assert.equal(m.get('OIDC_ALLOW_INSECURE_HTTP'), '1');
    assert.equal(m.get('WEB_ORIGIN'), 'http://localhost:5173');
    assert.equal(m.get('OAUTH_REDIRECT_URI'), 'http://localhost:5173/oauth/callback');
    assert.equal(m.get('VITE_PLATFORM_API_URL'), 'http://localhost:4000');
    assert.equal(m.get('VITE_PLATFORM_WS_URL'), 'ws://localhost:4000');
    assert.equal(m.get('VITE_EVENT_INGESTION_URL'), 'http://localhost:4010');
    assert.equal(m.get('VITE_OIDC_CLIENT_ID'), 'magnet-web');
    assert.ok(!m.has('MAGNET_DOMAIN'), 'a local install has no domain');
    assert.ok(!m.has('MAGNET_REALM_DIR'), 'a local install renders no realm');
    assert.ok(!m.has('VM_DRIVER'), 'with KVM the default driver stays');
    const secrets = SECRET_KEYS(m);
    assert.ok(secrets.length >= 25, `only ${secrets.length} secrets`);
    for (const k of secrets) assert.match(m.get(k), /^[A-Za-z0-9+/=:]{32,}$/, k);
    assert.match(m.get('TEMPORAL_PAYLOAD_KEY'), /^k1:[A-Za-z0-9+/]{43}=$/);
    assert.match(m.get('COMPUTER_TICKET_SECRET'), /^[0-9a-f]{64}$/);
    assert.match(m.get('POSTGRES_PASSWORD'), /^[0-9a-f]{48}$/);
  });

  test('every secret is different, and a second file gets different secrets', () => {
    const a = scratch();
    const b = scratch();
    assert.equal(a.run('--file', a.file).status, 0);
    assert.equal(b.run('--file', b.file).status, 0);
    const ma = envMap(a.text());
    const mb = envMap(b.text());
    const values = SECRET_KEYS(ma).map((k) => ma.get(k));
    assert.equal(new Set(values).size, values.length, 'two secrets of one file are equal');
    for (const k of SECRET_KEYS(ma))
      assert.notEqual(ma.get(k), mb.get(k), `${k} is the same in two files`);
  });

  test('the four Vault tokens differ (vault-init refuses a repeated value)', () => {
    const s = scratch();
    s.run('--file', s.file);
    const m = envMap(s.text());
    const t = [
      'VAULT_DEV_ROOT_TOKEN',
      'VAULT_MODEL_GATEWAY_TOKEN',
      'VAULT_OAUTH_BROKER_TOKEN',
      'VAULT_EGRESS_PROXY_TOKEN',
    ];
    assert.equal(new Set(t.map((k) => m.get(k))).size, 4);
  });

  test('--no-kvm and --image-tag add their keys; without them the keys are absent', () => {
    const s = scratch();
    assert.equal(s.run('--file', s.file, '--no-kvm', '--image-tag', 'abc123').status, 0);
    const m = envMap(s.text());
    assert.equal(m.get('VM_DRIVER'), 'fake');
    assert.equal(m.get('COMPUTER_VMS_AVAILABLE'), 'false');
    assert.equal(m.get('MAGNET_IMAGE_TAG'), 'abc123');
    const plain = scratch();
    plain.run('--file', plain.file);
    assert.ok(!envMap(plain.text()).has('MAGNET_IMAGE_TAG'));
  });

  test('the default file is .env of the checkout', () => {
    const s = scratch();
    assert.equal(s.run().status, 0);
    assert.equal(mode(s.file), '600');
  });

  test('output holds key names and counts only, never a value', () => {
    const s = scratch();
    const r = s.run('--file', s.file);
    const out = r.stdout + r.stderr;
    for (const [k, v] of envMap(s.text())) {
      if (SECRET_KEYS(new Map([[k, v]])).length)
        assert.ok(!out.includes(v), `${k} value in the output`);
    }
  });

  test('no temporary file is left next to the file', () => {
    const s = scratch();
    s.run('--file', s.file);
    s.run('--file', s.file);
    const left = spawnSync('ls', ['-A', s.dir], { encoding: 'utf8' })
      .stdout.split('\n')
      .filter(Boolean);
    assert.deepEqual(left.sort(), ['.env', 'deploy']);
  });
});

describe('env-gen.sh: domain mode matches deploy/install.sh', () => {
  test('same key names and same non-secret values as install.sh --render-only', () => {
    const s = scratch();
    mkdirSync(join(s.dir, 'infra/keycloak'), { recursive: true });
    cpSync(join(root, 'deploy/install.sh'), join(s.dir, 'deploy/install.sh'));
    cpSync(
      join(root, 'infra/keycloak/magnet-realm.json'),
      join(s.dir, 'infra/keycloak/magnet-realm.json'),
    );
    const inst = spawnSync(
      'bash',
      [join(s.dir, 'deploy/install.sh'), '--render-only', '--domain', DOMAIN, '--no-kvm'],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(inst.status, 0, inst.stderr);
    const viaInstall = envMap(s.text());
    const other = scratch();
    assert.equal(other.run('--file', other.file, '--domain', DOMAIN, '--no-kvm').status, 0);
    const direct = envMap(other.text());
    assert.deepEqual([...direct.keys()].sort(), [...viaInstall.keys()].sort());
    for (const [k, v] of direct) {
      if (!SECRET_KEYS(new Map([[k, v]])).length) assert.equal(viaInstall.get(k), v, k);
    }
    assert.equal(direct.get('MAGNET_DOMAIN'), DOMAIN);
    assert.equal(direct.get('OIDC_ALLOW_INSECURE_HTTP'), '');
    assert.equal(direct.get('MAGNET_REALM_DIR'), './deploy/rendered/realm');
    assert.equal(direct.get('VITE_PLATFORM_API_URL'), `https://api.${DOMAIN}`);
  });

  test('--domain alone selects domain mode', () => {
    const s = scratch();
    assert.equal(s.run('--file', s.file, '--domain', DOMAIN).status, 0);
    assert.equal(envMap(s.text()).get('MAGNET_DOMAIN'), DOMAIN);
  });

  test('a domain that is not a plain DNS name is refused and nothing is written', () => {
    for (const d of [
      '',
      'localhost',
      'Magnet.Example.com',
      'https://a.example.com',
      'a.example.com:8443',
      '10.0.0.1',
      'a.example.com\nX=1',
    ]) {
      const s = scratch();
      const r = s.run('--file', s.file, '--mode', 'domain', '--domain', d);
      assert.notEqual(r.status, 0, JSON.stringify(d));
      assert.throws(() => statSync(s.file), /ENOENT/, JSON.stringify(d));
    }
  });
});

describe('env-gen.sh: an existing file is only ever added to', () => {
  const fresh = () => {
    const s = scratch();
    assert.equal(s.run('--file', s.file).status, 0);
    return s;
  };

  test('a second run changes nothing, byte for byte', () => {
    const s = fresh();
    const before = s.text();
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.text(), before);
    assert.match(r.stdout, /already has every key/);
  });

  test('missing keys are added, every other line stays as it was, in place', () => {
    const s = fresh();
    const kept = s
      .text()
      .split('\n')
      .filter(
        (l) => !/^(MINIO_ROOT_PASSWORD|VAULT_EGRESS_PROXY_TOKEN|VITE_EVENT_INGESTION_URL)=/.test(l),
      );
    s.write(`${kept.join('\n')}`);
    const before = s.text();
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /MINIO_ROOT_PASSWORD/);
    assert.match(r.stdout, /VAULT_EGRESS_PROXY_TOKEN/);
    const after = s.text();
    assert.ok(
      after.startsWith(before.replace(/\n$/, '')),
      'the old text is not a prefix of the new',
    );
    const added = after
      .slice(before.replace(/\n$/, '').length)
      .split('\n')
      .filter((l) => /^[A-Z]/.test(l));
    assert.deepEqual(added.map((l) => l.split('=')[0]).sort(), [
      'MINIO_ROOT_PASSWORD',
      'VAULT_EGRESS_PROXY_TOKEN',
      'VITE_EVENT_INGESTION_URL',
    ]);
    assert.equal(envMap(after).get('VITE_EVENT_INGESTION_URL'), 'http://localhost:4010');
  });

  test('values that are there stay, even when odd: edited, quoted, with $ & \\ | and spaces, comments, unknown keys', () => {
    const s = fresh();
    const odd = [
      '# my own comment with KEY=value in it',
      'POSTGRES_PASSWORD=pa$$w0rd&|\\n"x y"',
      'WEB_ORIGIN=https://elsewhere.example/',
      'MY_OWN_KEY=1',
      'MAGNET_ADMIN_EMAILS=me@example.com',
      'MAGNET_RESTART_POLICY=',
      'VAULT_REVOKE_SHARED_TOKEN=',
    ];
    const lines = s
      .text()
      .split('\n')
      .filter(
        (l) =>
          !/^(POSTGRES_PASSWORD|WEB_ORIGIN|MAGNET_RESTART_POLICY|VAULT_REVOKE_SHARED_TOKEN)=/.test(
            l,
          ),
      );
    s.write([...odd, ...lines, 'TEMPORAL_DB_PASSWORD=keep-me', ''].join('\n'));
    // remove the generated TEMPORAL_DB_PASSWORD so the manual line is the only one, then run
    const before = s.text();
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    const after = s.text();
    for (const l of odd) assert.ok(after.split('\n').includes(l), `line lost: ${l}`);
    const m = envMap(after);
    assert.equal(m.get('POSTGRES_PASSWORD'), 'pa$$w0rd&|\\n"x y"');
    assert.equal(m.get('WEB_ORIGIN'), 'https://elsewhere.example/');
    assert.equal(m.get('MAGNET_RESTART_POLICY'), '', 'an empty restart policy is a choice');
    assert.equal(m.get('VAULT_REVOKE_SHARED_TOKEN'), '');
    assert.equal(after, before, 'nothing was missing, so nothing may change');
  });

  test('a secret on an empty line is filled in place; the lines around it do not move', () => {
    const s = fresh();
    const lines = s.text().split('\n');
    const i = lines.findIndex((l) => l.startsWith('KEYCLOAK_ADMIN_PASSWORD='));
    lines[i] = 'KEYCLOAK_ADMIN_PASSWORD=';
    const j = lines.findIndex((l) => l.startsWith('TEMPORAL_PAYLOAD_KEY='));
    lines[j] = 'TEMPORAL_PAYLOAD_KEY=';
    s.write(lines.join('\n'));
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    const out = s.text().split('\n');
    assert.equal(out.length, lines.length, 'no line was added or removed');
    assert.match(out[i], /^KEYCLOAK_ADMIN_PASSWORD=[0-9a-f]{48}$/);
    assert.match(out[j], /^TEMPORAL_PAYLOAD_KEY=k1:[A-Za-z0-9+/]{43}=$/);
    out.forEach((l, k) => {
      if (k !== i && k !== j) assert.equal(l, lines[k], `line ${k + 1} moved`);
    });
  });

  test('a commented-out key does not count as set', () => {
    const s = fresh();
    const lines = s
      .text()
      .split('\n')
      .map((l) => (l.startsWith('COMPUTER_TICKET_SECRET=') ? `# ${l}` : l));
    s.write(lines.join('\n'));
    assert.equal(s.run('--file', s.file).status, 0);
    assert.match(s.text(), /^# COMPUTER_TICKET_SECRET=/m);
    assert.match(s.text(), /^COMPUTER_TICKET_SECRET=[0-9a-f]{64}$/m);
  });

  test('a file whose last line has no newline does not swallow the first new key', () => {
    const s = scratch();
    s.write('POSTGRES_USER=postgres\nPOSTGRES_PASSWORD=abc');
    assert.equal(s.run('--file', s.file).status, 0);
    const m = envMap(s.text());
    assert.equal(m.get('POSTGRES_PASSWORD'), 'abc');
    assert.equal(m.get('POSTGRES_USER'), 'postgres');
    assert.ok(m.has('TEMPORAL_DB_PASSWORD'));
  });

  test('the last line of a repeated key is the one Compose reads, and it is not replaced', () => {
    const s = scratch();
    s.write('POSTGRES_PASSWORD=\nPOSTGRES_PASSWORD=second\n');
    assert.equal(s.run('--file', s.file).status, 0);
    assert.equal(envMap(s.text()).get('POSTGRES_PASSWORD'), 'second');
    assert.match(s.text(), /^POSTGRES_PASSWORD=\n/m, 'the earlier empty line stays');
  });

  test('a world-readable file is tightened to 600 when it is rewritten', () => {
    const s = fresh();
    const lines = s
      .text()
      .split('\n')
      .filter((l) => !l.startsWith('MINIO_ROOT_PASSWORD='));
    s.write(lines.join('\n'), 0o644);
    assert.equal(s.run('--file', s.file).status, 0);
    assert.equal(mode(s.file), '600');
  });

  test('a complete file with a loose mode is tightened to 600 and its content is not touched', () => {
    const s = fresh();
    const before = s.text();
    s.write(before, 0o644);
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(mode(s.file), '600');
    assert.equal(s.text(), before);
    assert.match(r.stdout, /nothing was changed/);
  });

  test('--check stays read-only: it does not change the mode of a complete file', () => {
    const s = fresh();
    s.write(s.text(), 0o644);
    assert.equal(s.run('--file', s.file, '--check').status, 0);
    assert.equal(mode(s.file), '644');
  });

  test('an export-prefixed or spaced line counts as set: nothing is appended, the value stays', () => {
    const s = fresh();
    const lines = s.text().split('\n');
    const i = lines.findIndex((l) => l.startsWith('POSTGRES_PASSWORD='));
    const j = lines.findIndex((l) => l.startsWith('MINIO_ROOT_PASSWORD='));
    const k = lines.findIndex((l) => l.startsWith('WEB_ORIGIN='));
    lines[i] = `export POSTGRES_PASSWORD=${lines[i].slice('POSTGRES_PASSWORD='.length)}`;
    lines[j] = `MINIO_ROOT_PASSWORD = ${lines[j].slice('MINIO_ROOT_PASSWORD='.length)}`;
    lines[k] = `  export   WEB_ORIGIN=${lines[k].slice('WEB_ORIGIN='.length)}`;
    const text = lines.join('\n');
    s.write(text);
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.text(), text, 'no line was appended or changed');
    assert.equal(s.run('--file', s.file, '--check').status, 0);
  });

  test('"export KEY=" with an empty value is filled in place, keeping the prefix, and never appended again', () => {
    const s = fresh();
    const lines = s.text().split('\n');
    const i = lines.findIndex((l) => l.startsWith('POSTGRES_PASSWORD='));
    const j = lines.findIndex((l) => l.startsWith('KEYCLOAK_ADMIN_PASSWORD='));
    lines[i] = 'export POSTGRES_PASSWORD=';
    lines[j] = 'KEYCLOAK_ADMIN_PASSWORD = ';
    s.write(lines.join('\n'));
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    const out = s.text().split('\n');
    assert.equal(out.length, lines.length, 'no line was added or removed');
    assert.match(out[i], /^export POSTGRES_PASSWORD=[0-9a-f]{48}$/);
    assert.match(out[j], /^KEYCLOAK_ADMIN_PASSWORD =[0-9a-f]{48}$/);
    assert.equal(
      out.filter((l) => /POSTGRES_PASSWORD=/.test(l) && !/_DB_/.test(l) && !/MINIO/.test(l)).length,
      1,
    );
    const again = s.text();
    assert.equal(s.run('--file', s.file).status, 0);
    assert.equal(s.text(), again, 'a second run changes nothing');
  });

  test('an empty key line led or spaced by a form feed or vertical tab is filled with its key name kept', () => {
    // grep's [[:space:]] matches \f and \v; the awk that rewrites the line must too, or the line becomes a bare value.
    const s = fresh();
    const lines = s.text().split('\n');
    const i = lines.findIndex((l) => l.startsWith('POSTGRES_PASSWORD='));
    const j = lines.findIndex((l) => l.startsWith('KEYCLOAK_ADMIN_PASSWORD='));
    const k = lines.findIndex((l) => l.startsWith('COMPUTER_TICKET_SECRET='));
    lines[i] = '\fPOSTGRES_PASSWORD=';
    lines[j] = '\vexport\fKEYCLOAK_ADMIN_PASSWORD\v=\f';
    lines[k] = 'COMPUTER_TICKET_SECRET\f=';
    s.write(lines.join('\n'));
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    const out = s.text().split('\n');
    assert.equal(out.length, lines.length, 'no line was added or removed');
    assert.match(out[i], /^\fPOSTGRES_PASSWORD=[0-9a-f]{48}$/);
    assert.match(out[j], /^\vexport\fKEYCLOAK_ADMIN_PASSWORD\v=[0-9a-f]{48}$/);
    assert.match(out[k], /^COMPUTER_TICKET_SECRET\f=[0-9a-f]{64}$/);
    assert.equal(
      out.filter((l) => /^[0-9a-f]{20,}$/.test(l)).length,
      0,
      'no line is a bare value without a key name',
    );
  });

  test('a Compose `KEY: value` line counts as setting the key: kept when set, filled in place when empty', () => {
    const s = fresh();
    const lines = s.text().split('\n');
    const i = lines.findIndex((l) => l.startsWith('POSTGRES_PASSWORD='));
    const j = lines.findIndex((l) => l.startsWith('KEYCLOAK_ADMIN_PASSWORD='));
    lines[i] = 'POSTGRES_PASSWORD: kept-by-hand';
    lines[j] = 'export KEYCLOAK_ADMIN_PASSWORD :';
    s.write(lines.join('\n'));
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    const out = s.text().split('\n');
    assert.equal(out.length, lines.length, 'no line was added or removed');
    assert.equal(out[i], 'POSTGRES_PASSWORD: kept-by-hand');
    assert.match(out[j], /^export KEYCLOAK_ADMIN_PASSWORD :[0-9a-f]{48}$/);
    assert.equal(
      out.filter((l) => /^POSTGRES_PASSWORD[=:]/.test(l)).length,
      1,
      'no second line was appended',
    );
  });

  test('a key whose name only ends like another one is not mistaken for it', () => {
    const s = scratch();
    s.write('export XPOSTGRES_PASSWORD=zzz\n# export POSTGRES_PASSWORD=zzz\n');
    assert.equal(s.run('--file', s.file).status, 0);
    assert.match(s.text(), /^POSTGRES_PASSWORD=[0-9a-f]{48}$/m);
  });

  test('an upgrade of a domain install adds the missing key with the domain of the file', () => {
    const s = scratch();
    assert.equal(s.run('--file', s.file, '--domain', DOMAIN).status, 0);
    const lines = s
      .text()
      .split('\n')
      .filter((l) => !l.startsWith('VITE_PLATFORM_WS_URL='));
    s.write(lines.join('\n'));
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(envMap(s.text()).get('VITE_PLATFORM_WS_URL'), `wss://api.${DOMAIN}`);
  });

  test('an upgrade never adds the insecure-OIDC switch to a domain install that lacks it', () => {
    const s = scratch();
    assert.equal(s.run('--file', s.file, '--domain', DOMAIN).status, 0);
    assert.equal(envMap(s.text()).get('OIDC_ALLOW_INSECURE_HTTP'), '');
    const lines = s
      .text()
      .split('\n')
      .filter((l) => !l.startsWith('OIDC_ALLOW_INSECURE_HTTP='));
    s.write(lines.join('\n'));
    assert.equal(s.run('--file', s.file).status, 0);
    assert.ok(!envMap(s.text()).has('OIDC_ALLOW_INSECURE_HTTP'));
  });

  test('MAGNET_FIRST_USER_ADMIN: 1 in a new local file, empty in a domain file, never added by an upgrade', () => {
    const local = scratch();
    assert.equal(local.run('--file', local.file).status, 0);
    assert.equal(envMap(local.text()).get('MAGNET_FIRST_USER_ADMIN'), '1');
    const domain = scratch();
    assert.equal(domain.run('--file', domain.file, '--domain', DOMAIN).status, 0);
    assert.ok(!envMap(domain.text()).get('MAGNET_FIRST_USER_ADMIN'));
    // An older local install that lacks the key keeps the rule off: an upgrade never switches access rules on.
    local.write(
      local
        .text()
        .split('\n')
        .filter((l) => !l.startsWith('MAGNET_FIRST_USER_ADMIN='))
        .join('\n'),
    );
    assert.equal(local.run('--file', local.file).status, 0);
    assert.ok(!envMap(local.text()).has('MAGNET_FIRST_USER_ADMIN'));
  });

  test('a newer key that an old install lacks is added without touching the old values', () => {
    // An .env of an older release: only a handful of keys.
    const s = scratch();
    const old =
      'MAGNET_DOMAIN=magnet.example.com\nPOSTGRES_USER=postgres\nPOSTGRES_PASSWORD=old-pg\nKEYCLOAK_ADMIN_USER=root\n';
    s.write(old);
    const r = s.run('--file', s.file);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(s.text().startsWith(old));
    const m = envMap(s.text());
    assert.equal(m.get('POSTGRES_PASSWORD'), 'old-pg');
    assert.equal(m.get('KEYCLOAK_ADMIN_USER'), 'root');
    assert.ok(m.has('COMPUTER_TICKET_SECRET') && m.has('TEMPORAL_PAYLOAD_KEY'));
  });
});

describe('env-gen.sh: --check and refusals', () => {
  test('--check writes nothing, exits 1 and names the missing keys; exits 0 when complete', () => {
    const s = scratch();
    s.write('POSTGRES_USER=postgres\n');
    const before = s.text();
    const r = s.run('--file', s.file, '--check');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /POSTGRES_PASSWORD/);
    assert.equal(s.text(), before);
    const none = scratch();
    assert.equal(none.run('--file', none.file, '--check').status, 1);
    assert.throws(() => statSync(none.file), /ENOENT/, '--check must not create the file');
    assert.equal(none.run('--file', none.file).status, 0);
    assert.equal(none.run('--file', none.file, '--check').status, 0);
  });

  test('a local file with --mode domain, and a domain file with --mode local, are refused unchanged', () => {
    const l = scratch();
    l.run('--file', l.file);
    const lb = l.text();
    const r1 = l.run('--file', l.file, '--mode', 'domain', '--domain', DOMAIN);
    assert.notEqual(r1.status, 0);
    assert.equal(l.text(), lb);
    const d = scratch();
    d.run('--file', d.file, '--domain', DOMAIN);
    const db = d.text();
    const r2 = d.run('--file', d.file, '--mode', 'local');
    assert.notEqual(r2.status, 0);
    assert.equal(d.text(), db);
  });

  test('another domain for an existing domain file is refused unchanged', () => {
    const d = scratch();
    d.run('--file', d.file, '--domain', DOMAIN);
    const before = d.text();
    const r = d.run('--file', d.file, '--domain', 'other.example.com');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /new install/);
    assert.equal(d.text(), before);
  });

  test('--domain with local mode, bad mode, bad image tag, unknown option, symlink and missing directory are refused', () => {
    const s = scratch();
    for (const args of [
      ['--mode', 'local', '--domain', DOMAIN],
      ['--mode', 'both'],
      ['--image-tag', 'latest'],
      ['--image-tag', 'dev'],
      ['--image-tag', 'a b'],
      ['--image-tag', ''],
      ['--frobnicate'],
    ]) {
      const r = s.run('--file', s.file, ...args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.throws(() => statSync(s.file), /ENOENT/, args.join(' '));
    }
    const target = join(s.dir, 'real.env');
    writeFileSync(target, 'A=1\n');
    symlinkSync(target, s.file);
    assert.notEqual(s.run('--file', s.file).status, 0);
    assert.equal(readFileSync(target, 'utf8'), 'A=1\n');
    assert.notEqual(s.run('--file', join(s.dir, 'nope/.env')).status, 0);
  });

  test('--help prints the usage and exits 0', () => {
    const r = scratch().run('--help');
    assert.equal(r.status, 0);
    assert.match(r.stdout, /--mode local\|domain/);
  });
});

describe('env-gen.sh: the keys the Compose files require', () => {
  /** Every ${VAR:?...} (required, non-empty) of a Compose or env file. */
  const required = (rel) =>
    [...readFileSync(join(root, rel), 'utf8').matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)].map(
      (m) => m[1],
    );

  test('a fresh local file sets every variable docker-compose.yml and the generated services require', () => {
    const s = scratch();
    s.run('--file', s.file);
    const m = envMap(s.text());
    const need = new Set([
      ...required('docker-compose.yml'),
      ...required('deploy/compose/services.generated.yml'),
    ]);
    assert.ok(need.size > 20, 'found only a few required variables: has the syntax changed?');
    // The realm directory belongs to the proxy overlay, which a local install does not use.
    for (const k of need)
      assert.ok(m.get(k), `${k} is required by Compose and is missing or empty`);
  });

  test('a fresh domain file also sets what the proxy overlay requires', () => {
    const s = scratch();
    s.run('--file', s.file, '--domain', DOMAIN);
    const m = envMap(s.text());
    for (const k of required('deploy/compose/proxy.yml'))
      assert.ok(m.get(k), `${k} is required by the proxy overlay`);
  });

  test('production.env keeps the values the local install relies on', () => {
    // The local file leaves MAGNET_NODE_ENV=production and the http OIDC opt-in to work together.
    const prod = envMap(readFileSync(join(root, 'deploy/compose/production.env'), 'utf8'));
    assert.equal(prod.get('MAGNET_NODE_ENV'), 'production');
    const s = scratch();
    s.run('--file', s.file);
    assert.equal(envMap(s.text()).get('OIDC_ALLOW_INSECURE_HTTP'), '1');
    assert.ok(!prod.has('OIDC_ALLOW_INSECURE_HTTP'), 'production.env would override the opt-in');
  });

  test('every key it writes is one the Compose files or services read, or a known host-only key', () => {
    const s = scratch();
    s.run('--file', s.file, '--no-kvm', '--image-tag', 'abc');
    const text = [
      'docker-compose.yml',
      'deploy/compose/services.generated.yml',
      'deploy/compose/proxy.yml',
      'deploy/compose/production.env',
    ]
      .map((f) => readFileSync(join(root, f), 'utf8'))
      .join('\n');
    const hostOnly = new Set(['POSTGRES_USER']);
    for (const k of envMap(s.text()).keys()) {
      if (hostOnly.has(k)) continue;
      assert.ok(text.includes(k), `${k} is written but no Compose file reads it`);
    }
    assert.ok(
      parse(readFileSync(join(root, 'docker-compose.yml'), 'utf8')),
      'docker-compose.yml parses',
    );
  });
});
