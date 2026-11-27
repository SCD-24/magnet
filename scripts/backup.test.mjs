import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  linkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// deploy/backup/{backup,restore}.sh (#1020): encrypted backup of a Compose install. Docker is
// replaced by deploy/backup/test/fake-docker.mjs; age and tar are real. The tests check the script
// logic (what is encrypted, when the stack stops and starts, what restore refuses), not Docker.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const VOLUMES = [
  'postgres18-data',
  'minio-data',
  'vault-data',
  'vault-init-data',
  'spire-server-data',
  'spire-agent-data',
  'computer-runtime-state',
  'computer-runtime-cold-tier',
];
const UNSEAL = 'UNSEAL-KEY-PLAINTEXT-MARKER-7f3a';
const ENV_SECRET = 'TEMPORAL_PAYLOAD_KEY=PAYLOAD-KEY-PLAINTEXT-MARKER-91bc';
const CA_KEY = 'CA-KEY-PLAINTEXT-MARKER-55de';

const hasAge =
  spawnSync('age', ['--version']).status === 0 &&
  spawnSync('age-keygen', ['--version']).status === 0;
if (!hasAge)
  console.warn(
    'WARNING: age/age-keygen not installed, skipping scripts/backup.test.mjs (apt install age)',
  );
const suite = hasAge ? describe : describe.skip;

/** Build an isolated fake install: repo copy with the scripts, .env, TLS dir, volumes, a fake docker. */
function makeInstall(base, name) {
  const dir = join(base, name);
  const repo = join(dir, 'p');
  const state = join(dir, 'state');
  const bin = join(dir, 'bin');
  const tls = join(dir, 'tls');
  for (const d of [join(repo, 'deploy'), state, bin, tls]) mkdirSync(d, { recursive: true });
  cpSync(join(repoRoot, 'deploy/backup'), join(repo, 'deploy/backup'), { recursive: true });
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh\nexec node "${join(repo, 'deploy/backup/test/fake-docker.mjs')}" "$@"\n`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_DOCKER_STATE: state,
    COMPOSE_PROJECT_NAME: 'p',
    MAGNET_TLS_DIR: tls,
  };
  delete env.MAGNET_BACKUP_RECIPIENT;
  return { dir, repo, state, tls, env };
}

function seed(inst) {
  for (const v of VOLUMES) mkdirSync(join(inst.state, 'volumes', `p_${v}`), { recursive: true });
  writeFileSync(join(inst.state, 'volumes/p_vault-init-data/unseal-key'), UNSEAL);
  writeFileSync(join(inst.state, 'volumes/p_postgres18-data/PG_VERSION'), '18\n');
  mkdirSync(join(inst.state, 'volumes/p_vault-data/sub'), { recursive: true });
  writeFileSync(join(inst.state, 'volumes/p_vault-data/sub/file'), 'vault storage');
  writeFileSync(join(inst.repo, '.env'), `${ENV_SECRET}\n`);
  mkdirSync(join(inst.tls, 'ca'), { recursive: true });
  writeFileSync(join(inst.tls, 'ca/ca.key'), CA_KEY);
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** The newest backup in out (the .sha256 file next to it is not the backup). */
const backupIn = (out) =>
  join(
    out,
    readdirSync(out).find((n) => n.endsWith('.tar.age')),
  );

const sh = (inst, script, args) =>
  spawnSync('bash', [join(inst.repo, 'deploy/backup', script), ...args], {
    env: inst.env,
    encoding: 'utf8',
  });
const calls = (inst) =>
  readFileSync(join(inst.state, 'calls.log'), 'utf8').split('\n').filter(Boolean);

/** Every regular file under dir, with its bytes, for plaintext scans. */
function* filesUnder(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* filesUnder(p);
    else yield p;
  }
}

suite('backup.sh and restore.sh', () => {
  let base;
  let pub;
  let identity;
  let otherIdentity;

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-backup-test-'));
    identity = join(base, 'key.txt');
    otherIdentity = join(base, 'other.txt');
    spawnSync('age-keygen', ['-o', identity], { encoding: 'utf8' });
    spawnSync('age-keygen', ['-o', otherIdentity], { encoding: 'utf8' });
    pub = spawnSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).stdout.trim();
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  test('refuses to run without a recipient and writes nothing', () => {
    const inst = makeInstall(base, 'norecipient');
    seed(inst);
    const out = join(inst.dir, 'out');
    const r = sh(inst, 'backup.sh', ['--out', out]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /never written unencrypted/);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(join(inst.state, 'calls.log')), false, 'docker must not be called');
  });

  test('rejects a private key as recipient, on the command line and in a file', () => {
    const inst = makeInstall(base, 'privkey');
    seed(inst);
    const secret = readFileSync(identity, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('AGE-SECRET-KEY'));
    const out = join(inst.dir, 'out');
    let r = sh(inst, 'backup.sh', ['--out', out, '--recipient', secret]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /private key/);
    r = sh(inst, 'backup.sh', ['--out', out, '--recipient-file', identity]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /private key/);
    assert.equal(existsSync(out), false);
  });

  test('has no option that turns encryption off', () => {
    const inst = makeInstall(base, 'noplain');
    seed(inst);
    const r = sh(inst, 'backup.sh', [
      '--out',
      join(inst.dir, 'out'),
      '--recipient',
      pub,
      '--no-encrypt',
    ]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /unknown option/);
  });

  test('writes one 0600 age file in a 0700 directory with no plaintext, and restarts the stack', () => {
    const inst = makeInstall(base, 'roundtrip');
    seed(inst);
    inst.env.FAKE_DOCKER_RUNNING = '1';
    const out = join(inst.dir, 'out');
    const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', pub]);
    assert.equal(r.status, 0, r.stderr);
    const names = readdirSync(out);
    assert.equal(names.length, 2, `unexpected files: ${names}`);
    assert.match(names[0], /^magnet-backup-\d{8}T\d{6}Z\.tar\.age$/);
    assert.equal(names[1], `${names[0]}.sha256`);
    assert.equal(
      readFileSync(join(out, names[1]), 'utf8'),
      `${sha256(join(out, names[0]))}  ${names[0]}\n`,
    );
    assert.match(r.stdout, new RegExp(`sha256 ${sha256(join(out, names[0]))}`));
    assert.equal(statSync(join(out, names[0])).mode & 0o777, 0o600);
    assert.equal(statSync(out).mode & 0o777, 0o700);
    const bytes = readFileSync(join(out, names[0]));
    assert.ok(bytes.subarray(0, 21).toString().startsWith('age-encryption.org/v1'));
    for (const marker of [UNSEAL, 'PAYLOAD-KEY-PLAINTEXT-MARKER', CA_KEY, 'vault storage']) {
      assert.equal(bytes.includes(marker), false, `${marker} is readable in the backup`);
    }
    assert.match(r.stdout, /encrypted with age/);
    const log = calls(inst);
    const stop = log.findIndex((c) => c === 'compose stop');
    const run = log.findIndex((c) => c.startsWith('run '));
    const start = log.findIndex((c) => c === 'compose start');
    assert.ok(stop >= 0 && stop < run && run < start, `order: ${log.join(' | ')}`);
    // nothing outside the output directory holds plaintext either
    const strays = [...filesUnder(inst.dir)].filter(
      (f) =>
        !f.startsWith(join(inst.dir, 'out')) &&
        !f.includes('/state/volumes/') &&
        !f.endsWith('/.env') &&
        !f.startsWith(inst.tls),
    );
    for (const f of strays) assert.equal(readFileSync(f).includes(UNSEAL), false, f);
  });

  test('restores the backup on a clean host with the private key, byte for byte', () => {
    const src = makeInstall(base, 'src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);

    const dst = makeInstall(base, 'dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    const read = (inst, rel) => readFileSync(join(inst.state, 'volumes', rel), 'utf8');
    assert.equal(read(dst, 'p_vault-init-data/unseal-key'), UNSEAL);
    assert.equal(read(dst, 'p_vault-data/sub/file'), 'vault storage');
    assert.equal(read(dst, 'p_postgres18-data/PG_VERSION'), '18\n');
    for (const v of VOLUMES) assert.ok(existsSync(join(dst.state, 'volumes', `p_${v}`)), v);
    assert.equal(readFileSync(join(dst.repo, '.env'), 'utf8'), `${ENV_SECRET}\n`);
    assert.equal(readFileSync(join(dst.tls, 'ca/ca.key'), 'utf8'), CA_KEY);
  });

  test('clean-host restore: from the backup and the key alone to install.sh --verify, on a host with no volumes (#1020)', () => {
    const DOMAIN = 'magnet.example.com';
    const installSh = (inst, ...args) =>
      spawnSync('bash', [join(inst.repo, 'deploy/install.sh'), ...args], {
        env: inst.env,
        encoding: 'utf8',
      });
    /** The files install.sh reads, next to the backup scripts in the scratch repo. */
    const withInstaller = (inst) => {
      cpSync(join(repoRoot, 'deploy/install.sh'), join(inst.repo, 'deploy/install.sh'));
      mkdirSync(join(inst.repo, 'infra/keycloak'), { recursive: true });
      cpSync(
        join(repoRoot, 'infra/keycloak/magnet-realm.json'),
        join(inst.repo, 'infra/keycloak/magnet-realm.json'),
      );
    };

    // Source install: a real .env and realm from install.sh, plus the volumes, TLS and proxy-data.
    const src = makeInstall(base, 'clean-src');
    withInstaller(src);
    seed(src);
    rmSync(join(src.repo, '.env'));
    const made = installSh(src, '--render-only', '--domain', DOMAIN);
    assert.equal(made.status, 0, made.stderr);
    writeFileSync(join(src.repo, '.env'), ENV_SECRET + '\n', { flag: 'a' });
    mkdirSync(join(src.state, 'volumes/p_proxy-data/caddy'), { recursive: true });
    writeFileSync(join(src.state, 'volumes/p_proxy-data/caddy/acme-account'), 'ACME-ACCOUNT');
    const out = join(src.dir, 'out');
    const b = sh(src, 'backup.sh', ['--out', out, '--recipient', pub]);
    assert.equal(b.status, 0, b.stderr);
    const file = backupIn(out);
    // A backup holds no rendered realm: that is why restore needs install.sh --render-realm.
    const members = spawnSync(
      'sh',
      ['-c', 'age -d -i "$1" "$2" | tar -tf -', 'sh', identity, file],
      {
        encoding: 'utf8',
      },
    ).stdout;
    assert.doesNotMatch(members, /rendered/);

    // A fresh host: nothing but the repository files and an empty TLS directory.
    const dst = makeInstall(base, 'clean-dst');
    withInstaller(dst);
    assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume before the restore');
    assert.equal(existsSync(join(dst.repo, '.env')), false);
    assert.equal(existsSync(join(dst.repo, 'deploy/rendered')), false);
    assert.deepEqual(readdirSync(dst.tls), []);

    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    // No --force was needed, and nothing was removed: the restore created every volume itself.
    const dockerCalls = calls(dst);
    assert.equal(
      dockerCalls.some((c) => /^volume (rm|prune)/.test(c)),
      false,
    );
    const created = dockerCalls
      .filter((c) => c.startsWith('volume create '))
      .map((c) => c.slice(14));
    assert.deepEqual(created.sort(), [...VOLUMES, 'proxy-data'].map((v) => 'p_' + v).sort());
    assert.equal(
      readFileSync(join(dst.state, 'volumes/p_proxy-data/caddy/acme-account'), 'utf8'),
      'ACME-ACCOUNT',
    );
    assert.equal(
      readFileSync(join(dst.repo, '.env'), 'utf8'),
      readFileSync(join(src.repo, '.env'), 'utf8'),
    );
    assert.equal(statSync(join(dst.repo, '.env')).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(dst.tls, 'ca/ca.key'), 'utf8'), CA_KEY);

    // The restored host has no rendered realm yet: the proxy overlay would not start, and --verify says why.
    assert.equal(existsSync(join(dst.repo, 'deploy/rendered')), false);
    const before = installSh(dst, '--verify');
    assert.notEqual(before.status, 0);
    assert.match(before.stderr, /no rendered realm/);

    // The documented next step: re-render from the restored .env, then verify. .env is left as it was.
    const envBefore = sha256(join(dst.repo, '.env'));
    const render = installSh(dst, '--render-realm');
    assert.equal(render.status, 0, render.stderr);
    assert.equal(sha256(join(dst.repo, '.env')), envBefore);
    const verify = installSh(dst, '--verify');
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, new RegExp('verify: ok for ' + DOMAIN));
    const realm = readFileSync(join(dst.repo, 'deploy/rendered/realm/magnet-realm.json'), 'utf8');
    assert.match(realm, /"registrationAllowed": false,/);
    assert.match(realm, new RegExp('"redirectUris": \\["https://' + DOMAIN + '/callback"\\]'));
  });

  test('proxy-data (ACME account and certificates) is backed up and restored when it exists (#1020)', () => {
    const src = makeInstall(base, 'pd-src');
    seed(src);
    mkdirSync(join(src.state, 'volumes/p_proxy-data/caddy'), { recursive: true });
    writeFileSync(join(src.state, 'volumes/p_proxy-data/caddy/acme-account'), 'ACME-ACCOUNT');
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);
    const dst = makeInstall(base, 'pd-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      readFileSync(join(dst.state, 'volumes/p_proxy-data/caddy/acme-account'), 'utf8'),
      'ACME-ACCOUNT',
    );
  });

  test('an install without the proxy volume still backs up, and restore does not create proxy-data (#1020)', () => {
    const src = makeInstall(base, 'nopd-src');
    seed(src);
    const out = join(src.dir, 'out');
    const b = sh(src, 'backup.sh', ['--out', out, '--recipient', pub]);
    assert.equal(b.status, 0, b.stderr);
    const file = backupIn(out);
    const dst = makeInstall(base, 'nopd-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(dst.state, 'volumes/p_proxy-data')), false);
  });

  test('the restore message gives the installer start command, not a bare `docker compose up -d` (#1020 S5)', () => {
    const src = makeInstall(base, 'msg-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);
    const r = sh(makeInstall(base, 'msg-dst'), 'restore.sh', [
      '--identity',
      identity,
      '--sha256',
      sha256(file),
      file,
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /deploy\/install\.sh --render-realm/);
    assert.match(r.stdout, /--env-file \.env --env-file deploy\/compose\/production\.env/);
    assert.match(r.stdout, /-f docker-compose\.yml -f deploy\/compose\/proxy\.yml up -d --build/);
    assert.match(r.stdout, /signup-guard/);
    assert.doesNotMatch(r.stdout, /Start the stack with: docker compose up -d\n/);
  });

  test('restore fails with the wrong key and leaves the target untouched', () => {
    const src = makeInstall(base, 'wrongkey-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);
    const dst = makeInstall(base, 'wrongkey-dst');
    const r = sh(dst, 'restore.sh', ['--identity', otherIdentity, '--sha256', sha256(file), file]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /cannot decrypt/);
    assert.equal(existsSync(join(dst.state, 'volumes')), false);
    assert.equal(existsSync(join(dst.repo, '.env')), false);
  });

  test('restore refuses a non-empty install without --force and replaces it with --force', () => {
    const src = makeInstall(base, 'force-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);

    const dst = makeInstall(base, 'force-dst');
    seed(dst);
    writeFileSync(join(dst.state, 'volumes/p_vault-init-data/stale'), 'stale');
    let r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not empty, nothing changed/);
    assert.equal(existsSync(join(dst.state, 'volumes/p_vault-init-data/stale')), true);

    r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), '--force', file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(dst.state, 'volumes/p_vault-init-data/stale')), false);
    assert.equal(
      readFileSync(join(dst.state, 'volumes/p_vault-init-data/unseal-key'), 'utf8'),
      UNSEAL,
    );
  });

  test('restore refuses while the stack is running', () => {
    const src = makeInstall(base, 'running-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const dst = makeInstall(base, 'running-dst');
    dst.env.FAKE_DOCKER_RUNNING = '1';
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--skip-checksum', backupIn(out)]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /stack is running/);
  });

  test('a failed encryption leaves no file behind and starts the stack again', () => {
    const inst = makeInstall(base, 'agefail');
    seed(inst);
    inst.env.FAKE_DOCKER_RUNNING = '1';
    const out = join(inst.dir, 'out');
    const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', 'age1notarealrecipientkey']);
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(out), []);
    assert.ok(calls(inst).includes('compose start'), 'stack must be started again');
  });

  test('a missing volume stops the backup before the stack is touched', () => {
    const inst = makeInstall(base, 'novolume');
    seed(inst);
    rmSync(join(inst.state, 'volumes/p_minio-data'), { recursive: true });
    inst.env.FAKE_DOCKER_RUNNING = '1';
    const r = sh(inst, 'backup.sh', ['--out', join(inst.dir, 'out'), '--recipient', pub]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /volume p_minio-data not found/);
    assert.equal(calls(inst).includes('compose stop'), false);
  });

  /**
   * Build a hostile backup: stage the given entries (path -> content, or {link: target}) in a
   * scratch tree, pack them with tar exactly as named (-P keeps '..' and absolute names), and
   * encrypt them to the real recipient, as anyone who knows the public key can.
   */
  function craft(name, entries, { hardlinkTo } = {}) {
    const dir = join(base, `craft-${name}`);
    const stage = join(dir, 'stage');
    mkdirSync(stage, { recursive: true });
    const names = [];
    for (const [rel, what] of Object.entries(entries)) {
      // an absolute member name is staged under abs/ and renamed by tar --transform
      const abs = join(stage, rel.startsWith('/') ? `abs${rel}` : rel);
      mkdirSync(dirname(abs), { recursive: true });
      if (typeof what === 'object') symlinkSync(what.link, abs);
      else writeFileSync(abs, what);
      names.push(rel.startsWith('/') ? `abs${rel}` : rel);
    }
    if (hardlinkTo) linkSync(join(stage, hardlinkTo.from), join(stage, hardlinkTo.to));
    const tarFile = join(dir, 'x.tar');
    const t = spawnSync('tar', [
      '-P',
      '--transform',
      's,^abs/,/,',
      '-C',
      stage,
      '-cf',
      tarFile,
      ...names,
      ...(hardlinkTo ? [hardlinkTo.to] : []),
    ]);
    assert.equal(t.status, 0, String(t.stderr));
    const file = join(dir, 'evil.tar.age');
    const a = spawnSync('age', ['-r', pub, '-o', file, tarFile]);
    assert.equal(a.status, 0, String(a.stderr));
    return file;
  }

  /** A restore of a crafted archive must be refused, and must change nothing. */
  function assertRefused(name, file, message) {
    const dst = makeInstall(base, `refused-${name}`);
    const outside = join(dst.dir, 'outside');
    writeFileSync(outside, 'untouched');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.notEqual(r.status, 0, 'a crafted archive must be refused');
    assert.match(r.stderr, message);
    assert.match(r.stderr, /Nothing was changed/);
    assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume may be created');
    assert.equal(existsSync(join(dst.repo, '.env')), false);
    assert.equal(existsSync(join(dst.repo, 'docker-compose.yml')), false);
    assert.equal(existsSync(join(dst.repo, 'deploy/evil.sh')), false);
    assert.deepEqual(readdirSync(dst.tls), []);
    assert.equal(readFileSync(outside, 'utf8'), 'untouched');
    assert.equal(
      readdirSync(dst.repo).filter((n) => n.startsWith('.env.restore')).length,
      0,
      'no staging file left in the repository',
    );
    assert.equal(
      calls(dst).some((c) => c.startsWith('run ')),
      false,
      'docker run must not be called',
    );
  }

  const GOOD = {
    'files/repo/.env': 'A=1\n',
    'files/tls/ca.crt': 'crt',
    'volumes/vault-data/data': 'v',
  };

  test('restore refuses a crafted archive that carries a repository file (docker-compose.yml)', () => {
    const file = craft('compose', { ...GOOD, 'files/repo/docker-compose.yml': 'services: {}\n' });
    assertRefused('compose', file, /unexpected member 'files\/repo\/docker-compose\.yml'/);
  });

  test('restore refuses a crafted archive with a script, a .git hook or an unknown volume', () => {
    assertRefused(
      'script',
      craft('script', { ...GOOD, 'files/repo/deploy/evil.sh': 'id\n' }),
      /unexpected member 'files\/repo\/deploy\/evil\.sh'/,
    );
    assertRefused(
      'hook',
      craft('hook', { ...GOOD, 'files/repo/.git/hooks/post-checkout': 'id\n' }),
      /unexpected member/,
    );
    assertRefused(
      'volume',
      craft('volume', { ...GOOD, 'volumes/not-a-volume/f': 'x' }),
      /unexpected member 'volumes\/not-a-volume\/f'/,
    );
  });

  test('restore refuses a crafted archive with .. or absolute member names', () => {
    assertRefused(
      'dotdot',
      craft('dotdot', { ...GOOD, '../evil': 'x' }),
      /unexpected member '\.\.\/evil'/,
    );
    assertRefused(
      'dotdot-inner',
      craft('dotdot-inner', { ...GOOD, 'volumes/vault-data/../../../evil': 'x' }),
      /unexpected member/,
    );
    const abs = join(base, 'abs-target');
    assertRefused('absolute', craft('absolute', { ...GOOD, [abs]: 'x' }), /unexpected member/);
    assert.equal(existsSync(abs), false);
  });

  test('restore refuses symbolic and hard links, even inside an allowed path', () => {
    assertRefused(
      'symlink',
      craft('symlink', { ...GOOD, 'volumes/vault-data/escape': { link: '/etc' } }),
      /links, devices or other special members/,
    );
    assertRefused(
      'symlink-env',
      craft('symlink-env', {
        'files/repo/.env': { link: '../docker-compose.yml' },
        'files/tls/a': 'x',
        'volumes/vault-data/f': 'x',
      }),
      /links, devices or other special members/,
    );
    assertRefused(
      'hardlink',
      craft('hardlink', GOOD, {
        hardlinkTo: { from: 'files/tls/ca.crt', to: 'volumes/vault-data/hl' },
      }),
      /links, devices or other special members/,
    );
  });

  test('restore refuses an archive that is not a backup.sh archive (no .env, no TLS)', () => {
    assertRefused(
      'noenv',
      craft('noenv', { 'files/tls/a': 'x', 'volumes/vault-data/f': 'x' }),
      /exactly one \.env/,
    );
    assertRefused(
      'notls',
      craft('notls', { 'files/repo/.env': 'A=1\n', 'volumes/vault-data/f': 'x' }),
      /no TLS directory/,
    );
  });

  test('restore accepts a hand-made archive that holds only the expected members', () => {
    const file = craft('good', GOOD);
    const dst = makeInstall(base, 'good-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dst.repo, '.env'), 'utf8'), 'A=1\n');
    assert.equal(readFileSync(join(dst.tls, 'ca.crt'), 'utf8'), 'crt');
    assert.equal(readFileSync(join(dst.state, 'volumes/p_vault-data/data'), 'utf8'), 'v');
    assert.equal(readdirSync(dst.repo).filter((n) => n.startsWith('.env.restore')).length, 0);
    assert.deepEqual(
      readdirSync(dirname(file)).filter((n) => n.startsWith('.magnet-restore')),
      [],
    );
  });

  test('restore never mounts the repository checkout into the container', () => {
    const src = makeInstall(base, 'nomount-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);
    const dst = makeInstall(base, 'nomount-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    const runs = calls(dst).filter((c) => c.startsWith('run '));
    assert.ok(runs.length > 0);
    for (const c of runs) assert.equal(c.includes(`${dst.repo}:`), false, c);
    assert.equal(
      runs.every((c) => c.includes('@sha256:')),
      true,
      'image must be pinned by digest',
    );
  });

  test('restore refuses a wrong or missing checksum and a file changed after it was recorded', () => {
    const src = makeInstall(base, 'sum-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);
    const good = sha256(file);
    const dst = makeInstall(base, 'sum-dst');
    let r = sh(dst, 'restore.sh', ['--identity', identity, file]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /sha256 of the backup is required/);
    r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', 'zz', file]);
    assert.match(r.stderr, /64 hex digits/);
    // a crafted but perfectly valid archive, swapped in for the real one: the recorded hash catches it
    const evil = craft('swap', { ...GOOD, 'files/repo/docker-compose.yml': 'x' });
    r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', good, evil]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /sha256 mismatch/);
    // the sidecar file written by backup.sh works as --sha256-file
    r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256-file', `${file}.sha256`, file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(dst.repo, 'docker-compose.yml')), false);
    assert.equal(good, sha256(file));
  });
});
