import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  readFileSync,
  realpathSync,
  rmSync,
  linkSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
const COLD_TIER = 'computer-runtime-cold-tier';
const BACKED_UP = VOLUMES.filter((v) => v !== COLD_TIER);
const MIGRATIONS = ['0001_foundation.sql', '0002_registry.sql', '0010_newer_thing.sql'];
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

const ageVersion = /(\d+)\.(\d+)/.exec(
  hasAge ? (spawnSync('age', ['--version'], { encoding: 'utf8' }).stdout ?? '') : '',
);
const hasPq = !!ageVersion && (Number(ageVersion[1]) > 1 || Number(ageVersion[2]) >= 3);
if (hasAge && !hasPq)
  console.warn(
    `WARNING: age ${ageVersion?.[0] ?? '(unknown version)'} is older than 1.3.0: the post-quantum cases of scripts/backup.test.mjs are skipped, and the rest run with classical keys and --allow-legacy-recipient`,
  );
const keygen = (file) =>
  spawnSync('age-keygen', hasPq ? ['-pq', '-o', file] : ['-o', file], { encoding: 'utf8' });
const pqTest = (name, fn) => test(name, { skip: !hasPq && 'needs age 1.3.0 or newer' }, fn);

function makeInstall(base, name) {
  const dir = join(base, name);
  const repo = join(dir, 'p');
  const state = join(dir, 'state');
  const bin = join(dir, 'bin');
  const tls = join(dir, 'tls');
  for (const d of [join(repo, 'deploy'), state, bin, tls]) mkdirSync(d, { recursive: true });
  cpSync(join(repoRoot, 'deploy/backup'), join(repo, 'deploy/backup'), { recursive: true });
  mkdirSync(join(repo, 'db/migrations'), { recursive: true });
  for (const m of MIGRATIONS) writeFileSync(join(repo, 'db/migrations', m), '-- test\n');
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
    MAGNET_ERASURE_LEDGER: join(dir, 'erasure-ledger'),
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
const backupIn = (out) =>
  join(
    out,
    readdirSync(out).find((n) => n.endsWith('.tar.age')),
  );

const sh = (inst, script, args, { strict = false, env = inst.env } = {}) =>
  spawnSync(
    'bash',
    [
      join(inst.repo, 'deploy/backup', script),
      ...args,
      ...(script === 'backup.sh' && !hasPq && !strict ? ['--allow-legacy-recipient'] : []),
    ],
    { env, encoding: 'utf8' },
  );
const calls = (inst) =>
  readFileSync(join(inst.state, 'calls.log'), 'utf8').split('\n').filter(Boolean);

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
    keygen(identity);
    keygen(otherIdentity);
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

  const FAKE_PQ = `age1pq1${'q'.repeat(60)}`;
  const classicPub = () => {
    const key = join(base, 'classic-key.txt');
    if (!existsSync(key)) spawnSync('age-keygen', ['-o', key], { encoding: 'utf8' });
    return spawnSync('age-keygen', ['-y', key], { encoding: 'utf8' }).stdout.trim();
  };
  const assertRefusedByDefault = (inst, out, r) => {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /post-quantum/);
    assert.match(r.stderr, /--allow-legacy-recipient/);
    assert.match(r.stderr, /Nothing was changed/);
    assert.equal(existsSync(out), false, 'nothing is created before the recipient is accepted');
    assert.equal(
      existsSync(join(inst.state, 'calls.log')),
      false,
      'no docker call: the stack is untouched',
    );
  };

  pqTest(
    'accepts a post-quantum recipient (age1pq1...) with no flag and prints no legacy warning',
    () => {
      const inst = makeInstall(base, 'pq-accept');
      seed(inst);
      const out = join(inst.dir, 'out');
      assert.match(pub, /^age1pq1/);
      const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', pub], { strict: true });
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /allow-legacy-recipient/);
      const info = spawnSync('age-inspect', ['--json', backupIn(out)], { encoding: 'utf8' });
      if (info.status === 0) assert.match(info.stdout, /"postquantum": *"yes"/);
      const back = sh(
        inst,
        'restore.sh',
        ['--identity', identity, '--skip-checksum', backupIn(out)],
        {
          strict: true,
        },
      );
      assert.doesNotMatch(back.stderr, /not post-quantum/);
    },
  );

  test('refuses a classical age1... recipient by default, and writes nothing', () => {
    const inst = makeInstall(base, 'classic-refused');
    seed(inst);
    inst.env.FAKE_DOCKER_RUNNING = '1';
    const out = join(inst.dir, 'out');
    const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', classicPub()], { strict: true });
    assertRefusedByDefault(inst, out, r);
    const viaEnv = sh(inst, 'backup.sh', ['--out', out], {
      strict: true,
      env: { ...inst.env, MAGNET_BACKUP_RECIPIENT: classicPub() },
    });
    assertRefusedByDefault(inst, out, viaEnv);
  });

  test('an environment variable cannot turn the legacy check off', () => {
    const inst = makeInstall(base, 'no-legacy-env');
    seed(inst);
    const out = join(inst.dir, 'out');
    const env = { ...inst.env, MAGNET_ALLOW_LEGACY_RECIPIENT: '1', ALLOW_LEGACY_RECIPIENT: '1' };
    const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', classicPub()], {
      strict: true,
      env,
    });
    assertRefusedByDefault(inst, out, r);
  });

  test('refuses an ssh-ed25519 and an ssh-rsa recipient by default', () => {
    const inst = makeInstall(base, 'ssh-refused');
    seed(inst);
    const out = join(inst.dir, 'out');
    for (const key of [
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@example',
      'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 test@example',
    ]) {
      const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', key], { strict: true });
      assertRefusedByDefault(inst, out, r);
    }
  });

  test('refuses a recipient file with one classical line among post-quantum lines', () => {
    const inst = makeInstall(base, 'file-mixed');
    seed(inst);
    const out = join(inst.dir, 'out');
    const file = join(inst.dir, 'recipients.txt');
    writeFileSync(
      file,
      `# operators\r\n${FAKE_PQ}\r\n\r\n${FAKE_PQ}x\n${classicPub()}\n${FAKE_PQ}y\n`,
    );
    const r = sh(inst, 'backup.sh', ['--out', out, '--recipient-file', file], { strict: true });
    assertRefusedByDefault(inst, out, r);
    writeFileSync(file, `${FAKE_PQ}\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMq t\n`);
    assertRefusedByDefault(
      inst,
      out,
      sh(inst, 'backup.sh', ['--out', out, '--recipient-file', file], { strict: true }),
    );
    writeFileSync(file, '# nothing here\n\n');
    const empty = sh(inst, 'backup.sh', ['--out', out, '--recipient-file', file], { strict: true });
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /holds no public key/);
    assert.equal(existsSync(out), false);
  });

  test('--allow-legacy-recipient accepts a classical recipient, an ssh key list line and prints one warning', () => {
    const inst = makeInstall(base, 'legacy-ok');
    seed(inst);
    const out = join(inst.dir, 'out');
    const r = sh(
      inst,
      'backup.sh',
      ['--out', out, '--recipient', classicPub(), '--allow-legacy-recipient'],
      {
        strict: true,
      },
    );
    assert.equal(r.status, 0, r.stderr);
    const warnings = r.stderr.split('\n').filter((l) => /allow-legacy-recipient/.test(l));
    assert.equal(warnings.length, 1, r.stderr);
    assert.match(warnings[0], /quantum computer; this backup is not protected/);
    const bytes = readFileSync(backupIn(out));
    assert.ok(bytes.subarray(0, 21).toString().startsWith('age-encryption.org/v1'));
    const dst = makeInstall(base, 'legacy-restore');
    const keyFile = join(base, 'classic-key.txt');
    const back = sh(dst, 'restore.sh', ['--identity', keyFile, '--skip-checksum', backupIn(out)], {
      strict: true,
    });
    assert.equal(back.status, 0, back.stderr);
    const alone = sh(
      inst,
      'backup.sh',
      ['--out', join(inst.dir, 'out2'), '--allow-legacy-recipient'],
      {
        strict: true,
      },
    );
    assert.notEqual(alone.status, 0);
    assert.match(alone.stderr, /never written unencrypted/);
  });

  test('--allow-legacy-recipient still refuses a private key and writes nothing', () => {
    const inst = makeInstall(base, 'legacy-private');
    seed(inst);
    const out = join(inst.dir, 'out');
    const secret = readFileSync(identity, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('AGE-SECRET-KEY'));
    const r = sh(
      inst,
      'backup.sh',
      ['--out', out, '--recipient', secret, '--allow-legacy-recipient'],
      {
        strict: true,
      },
    );
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /private key/);
    assert.equal(existsSync(out), false);
  });

  const withAgeVersion = (inst, version) => {
    const bin = join(inst.dir, 'oldage');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'age'),
      `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "stub age: refuses to encrypt" >&2\nexit 3\n`,
    );
    chmodSync(join(bin, 'age'), 0o755);
    return { ...inst.env, PATH: `${bin}:${inst.env.PATH}` };
  };

  test('refuses an age older than 1.3.0 without the flag, before the stack is touched', () => {
    const inst = makeInstall(base, 'old-age');
    seed(inst);
    inst.env.FAKE_DOCKER_RUNNING = '1';
    const out = join(inst.dir, 'out');
    for (const version of ['1.2.1', 'v1.0.0', '1.2.99', 'v0.9.0', '0.10.0']) {
      const env = withAgeVersion(inst, version);
      const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', FAKE_PQ], {
        strict: true,
        env,
      });
      assert.notEqual(r.status, 0, version);
      assert.match(r.stderr, /age 1\.3\.0 or newer is needed/, version);
      assert.match(r.stderr, /github\.com\/FiloSottile\/age\/releases/);
      assert.match(r.stderr, /trixie ships 1\.2\.1/);
      assert.equal(existsSync(out), false, version);
      assert.equal(existsSync(join(inst.state, 'calls.log')), false, 'the stack is untouched');
    }
  });

  test('the age version check accepts 1.3.0 and newer (it reaches the encryption step)', () => {
    const inst = makeInstall(base, 'new-age-version');
    seed(inst);
    const out = join(inst.dir, 'out');
    for (const version of ['1.3.0', 'v1.4.0', '1.10.2', '2.0.0']) {
      const env = withAgeVersion(inst, version);
      const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', FAKE_PQ], {
        strict: true,
        env,
      });
      assert.notEqual(r.status, 0, 'the stub age never encrypts');
      assert.doesNotMatch(r.stderr, /or newer is needed/, version);
      assert.match(r.stderr, /stub age/, version);
    }
  });

  test('--allow-legacy-recipient does not require age 1.3.0', () => {
    const inst = makeInstall(base, 'legacy-old-age');
    seed(inst);
    const env = withAgeVersion(inst, '1.2.1');
    const r = sh(
      inst,
      'backup.sh',
      ['--out', join(inst.dir, 'out'), '--recipient', classicPub(), '--allow-legacy-recipient'],
      { strict: true, env },
    );
    assert.doesNotMatch(r.stderr, /or newer is needed/);
    assert.match(r.stderr, /stub age/, 'it went on to the encryption step');
  });

  test('restore.sh says so when the archive is classical and age-inspect can tell, and never refuses it', () => {
    const inst = makeInstall(base, 'restore-note');
    seed(inst);
    const out = join(inst.dir, 'out');
    assert.equal(
      sh(
        inst,
        'backup.sh',
        ['--out', out, '--recipient', classicPub(), '--allow-legacy-recipient'],
        {
          strict: true,
        },
      ).status,
      0,
    );
    const dst = makeInstall(base, 'restore-note-dst');
    const keyFile = join(base, 'classic-key.txt');
    const r = sh(dst, 'restore.sh', ['--identity', keyFile, '--skip-checksum', backupIn(out)], {
      strict: true,
    });
    assert.equal(r.status, 0, r.stderr);
    const hasInspect =
      spawnSync('age-inspect', ['--help'], { encoding: 'utf8' }).error === undefined;
    if (hasInspect) assert.match(r.stderr, /not post-quantum/);
    else assert.doesNotMatch(r.stderr, /not post-quantum/);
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
    for (const v of BACKED_UP) assert.ok(existsSync(join(dst.state, 'volumes', `p_${v}`)), v);
    assert.equal(existsSync(join(dst.state, 'volumes', 'p_' + COLD_TIER)), false, COLD_TIER);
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
    const withInstaller = (inst) => {
      cpSync(join(repoRoot, 'deploy/install.sh'), join(inst.repo, 'deploy/install.sh'));
      cpSync(join(repoRoot, 'deploy/env-gen.sh'), join(inst.repo, 'deploy/env-gen.sh'));
      mkdirSync(join(inst.repo, 'infra/keycloak'), { recursive: true });
      cpSync(
        join(repoRoot, 'infra/keycloak/magnet-realm.json'),
        join(inst.repo, 'infra/keycloak/magnet-realm.json'),
      );
    };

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
    const members = spawnSync(
      'sh',
      ['-c', 'age -d -i "$1" "$2" | tar -tf -', 'sh', identity, file],
      {
        encoding: 'utf8',
      },
    ).stdout;
    assert.doesNotMatch(members, /rendered/);

    const dst = makeInstall(base, 'clean-dst');
    withInstaller(dst);
    assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume before the restore');
    assert.equal(existsSync(join(dst.repo, '.env')), false);
    assert.equal(existsSync(join(dst.repo, 'deploy/rendered')), false);
    assert.deepEqual(readdirSync(dst.tls), []);

    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    const dockerCalls = calls(dst);
    assert.equal(
      dockerCalls.some((c) => /^volume (rm|prune)/.test(c)),
      false,
    );
    const created = dockerCalls
      .filter((c) => c.startsWith('volume create '))
      .map((c) => c.slice(14));
    assert.deepEqual(created.sort(), [...BACKED_UP, 'proxy-data'].map((v) => 'p_' + v).sort());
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

    assert.equal(existsSync(join(dst.repo, 'deploy/rendered')), false);
    const before = installSh(dst, '--verify');
    assert.notEqual(before.status, 0);
    assert.match(before.stderr, /no rendered realm/);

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

  describe('MAGNET_TLS_DIR comes from the restored .env, not only from the shell (#1020 R2)', () => {
    const backupWithTlsDirInEnv = (name, envLine) => {
      const src = makeInstall(base, `${name}-src`);
      seed(src);
      writeFileSync(join(src.repo, '.env'), `${ENV_SECRET}\n${envLine}\n`);
      const out = join(src.dir, 'out');
      assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
      return backupIn(out);
    };
    const restoreArgs = (file) => ['--identity', identity, '--sha256', sha256(file), file];

    test('restores the TLS files where the .env points when the shell sets nothing', () => {
      const file = backupWithTlsDirInEnv('tlsenv', 'MAGNET_TLS_DIR=./certs/prod');
      const dst = makeInstall(base, 'tlsenv-dst');
      delete dst.env.MAGNET_TLS_DIR;
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(join(dst.repo, 'certs/prod/ca/ca.key'), 'utf8'), CA_KEY);
      assert.equal(existsSync(join(dst.repo, 'infra/tls/dev')), false, 'not the default directory');
    });

    test('reads the Compose spellings of the key: spaces around it, a colon, export (infosec L1)', () => {
      const forms = [
        'MAGNET_TLS_DIR = ./certs/prod',
        'MAGNET_TLS_DIR: ./certs/prod',
        '  export MAGNET_TLS_DIR =  ./certs/prod',
      ];
      for (const [i, form] of forms.entries()) {
        const tag = `tlsform${'abc'[i]}`;
        const file = backupWithTlsDirInEnv(tag, form);
        const dst = makeInstall(base, `${tag}-dst`);
        delete dst.env.MAGNET_TLS_DIR;
        const r = sh(dst, 'restore.sh', restoreArgs(file));
        assert.equal(r.status, 0, form + r.stderr);
        assert.equal(readFileSync(join(dst.repo, 'certs/prod/ca/ca.key'), 'utf8'), CA_KEY, form);
        assert.equal(
          existsSync(join(dst.repo, 'infra/tls/dev')),
          false,
          `${form}: not the default directory`,
        );
      }
    });

    test('accepts a shell value that names the same directory', () => {
      const file = backupWithTlsDirInEnv('tlssame', 'MAGNET_TLS_DIR="./certs/prod/"');
      const dst = makeInstall(base, 'tlssame-dst');
      dst.env.MAGNET_TLS_DIR = join(dst.repo, 'certs/prod');
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(join(dst.repo, 'certs/prod/ca/ca.key'), 'utf8'), CA_KEY);
    });

    test('refuses a shell value that differs from the .env and changes nothing', () => {
      const file = backupWithTlsDirInEnv('tlsdiff', 'MAGNET_TLS_DIR=./certs/prod');
      const dst = makeInstall(base, 'tlsdiff-dst');
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.notEqual(r.status, 0);
      assert.match(
        r.stderr,
        /MAGNET_TLS_DIR is '.*' in this shell but '\.\/certs\/prod' in the \.env/,
      );
      assert.match(r.stderr, /Nothing was changed/);
      assert.deepEqual(readdirSync(dst.tls), []);
      assert.equal(existsSync(join(dst.repo, 'certs')), false);
      assert.equal(existsSync(join(dst.repo, '.env')), false);
      assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume was created');
    });

    const refused = (name, tlsValue, reason, { shell, args = [] } = {}) => {
      const file = backupWithTlsDirInEnv(name, `MAGNET_TLS_DIR=${tlsValue}`);
      const dst = makeInstall(base, `${name}-dst`);
      seed(dst);
      writeFileSync(join(dst.state, 'volumes/p_minio-data/marker'), 'keep');
      if (shell === undefined) delete dst.env.MAGNET_TLS_DIR;
      else dst.env.MAGNET_TLS_DIR = shell;
      const r = sh(dst, 'restore.sh', [...restoreArgs(file), ...args]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /is refused/);
      assert.match(r.stderr, reason);
      assert.match(r.stderr, /Nothing was changed/);
      assert.equal(readFileSync(join(dst.tls, 'ca/ca.key'), 'utf8'), CA_KEY, 'TLS dir untouched');
      assert.equal(
        existsSync(join(dst.state, 'volumes/p_minio-data/marker')),
        true,
        'a --force wipe did not run',
      );
      return dst;
    };

    test('refuses "/" from the .env, also with --force and with the same value exported', () => {
      refused('tlsroot', '/', /filesystem root/, { args: ['--force'] });
      refused('tlsroot2', '/', /filesystem root/, { shell: '/', args: ['--force'] });
      refused('tlsroot3', '/./', /filesystem root/, { args: ['--force'] });
      refused('tlsroot4', '"//"', /filesystem root/, { args: ['--force'] });
    });

    test('refuses a ".." component from the .env', () => {
      refused('tlsdots', './certs/../../escape', /'\.\.' component/, { args: ['--force'] });
      refused('tlsdots2', '..', /'\.\.' component/, { args: ['--force'] });
    });

    test('refuses a directory outside the checkout from the .env, and says how to allow it', () => {
      const outside = join(base, 'tlsout-elsewhere');
      const dst = refused('tlsout', outside, /not inside the checkout/, { args: ['--force'] });
      assert.equal(existsSync(outside), false);
      assert.ok(dst);
    });

    test('refuses a ".." that survives resolving, from the .env and from the shell (#1020 I5)', () => {
      const nx = join(base, 'tlsnx-nonexistent');
      refused('tlsnx', nx + '/..', /'\.\.' component/, { shell: nx + '/..', args: ['--force'] });
      const file = backupWithTlsDirInEnv('tlsnx2', 'A_OTHER=1');
      const dst = makeInstall(base, 'tlsnx2-dst');
      dst.env.MAGNET_TLS_DIR = nx + '/..';
      const r = sh(dst, 'restore.sh', [...restoreArgs(file), '--force']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /is refused.*'\.\.' component/);
      assert.match(r.stderr, /Nothing was changed/);
      assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume may be created');
    });

    test('refuses .git and a directory with files git tracks, also with --force (#1020 I4)', () => {
      const file = backupWithTlsDirInEnv('tlsgit', 'MAGNET_TLS_DIR=./.git/hooks');
      const dst = makeInstall(base, 'tlsgit-dst');
      delete dst.env.MAGNET_TLS_DIR;
      mkdirSync(join(dst.repo, '.git/hooks'), { recursive: true });
      writeFileSync(join(dst.repo, '.git/hooks/pre-commit'), 'keep');
      const r = sh(dst, 'restore.sh', [...restoreArgs(file), '--force']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /is refused.*inside \.git/);
      assert.match(r.stderr, /Nothing was changed/);
      assert.equal(readFileSync(join(dst.repo, '.git/hooks/pre-commit'), 'utf8'), 'keep');
      assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume may be created');

      const tracked = backupWithTlsDirInEnv('tlstracked', 'MAGNET_TLS_DIR=./deploy/backup');
      const dst2 = makeInstall(base, 'tlstracked-dst');
      delete dst2.env.MAGNET_TLS_DIR;
      const git = (...args) => spawnSync('git', ['-C', dst2.repo, ...args], { encoding: 'utf8' });
      assert.equal(git('init', '-q').status, 0);
      assert.equal(git('add', 'deploy/backup/restore.sh').status, 0);
      const r2 = sh(dst2, 'restore.sh', [...restoreArgs(tracked), '--force']);
      assert.notEqual(r2.status, 0);
      assert.match(r2.stderr, /is refused.*files that git tracks/);
      assert.equal(existsSync(join(dst2.repo, 'deploy/backup/restore.sh')), true);

      const upper = backupWithTlsDirInEnv('tlstrackedupper', 'MAGNET_TLS_DIR=./DEPLOY/BACKUP');
      const r3 = sh(dst2, 'restore.sh', [...restoreArgs(upper), '--force']);
      assert.notEqual(r3.status, 0);
      assert.match(r3.stderr, /is refused.*files that git tracks/);
      assert.equal(existsSync(join(dst2.state, 'volumes')), false, 'no volume may be created');
    });

    test('refuses .GIT (a case-insensitive file system) and a checkout whose git cannot answer (#1020)', () => {
      const upper = backupWithTlsDirInEnv('tlsupper', 'MAGNET_TLS_DIR=./.GIT/hooks');
      const dst = makeInstall(base, 'tlsupper-dst');
      delete dst.env.MAGNET_TLS_DIR;
      const r = sh(dst, 'restore.sh', [...restoreArgs(upper), '--force']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /is refused.*inside \.git/);
      assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume may be created');

      const file = backupWithTlsDirInEnv('tlsbadgit', 'MAGNET_TLS_DIR=./tlsdir');
      const dst2 = makeInstall(base, 'tlsbadgit-dst');
      delete dst2.env.MAGNET_TLS_DIR;
      mkdirSync(join(dst2.repo, '.git'), { recursive: true });
      const r2 = sh(dst2, 'restore.sh', [...restoreArgs(file), '--force']);
      assert.notEqual(r2.status, 0);
      assert.match(r2.stderr, /is refused.*git ls-files failed/);
      assert.match(r2.stderr, /Nothing was changed/);
      assert.equal(existsSync(join(dst2.state, 'volumes')), false, 'no volume may be created');

      const dst3 = makeInstall(base, 'tlsgoodgit-dst');
      delete dst3.env.MAGNET_TLS_DIR;
      assert.equal(
        spawnSync('git', ['-C', dst3.repo, 'init', '-q'], { encoding: 'utf8' }).status,
        0,
      );
      const r3 = sh(dst3, 'restore.sh', [...restoreArgs(file), '--force']);
      assert.doesNotMatch(r3.stderr, /is refused/);
    });

    test('refuses the checkout itself and a symlink inside it that leads outside', () => {
      refused('tlsself', '.', /not inside the checkout/, { args: ['--force'] });
      const file = backupWithTlsDirInEnv('tlslink', 'MAGNET_TLS_DIR=./link');
      const dst = makeInstall(base, 'tlslink-dst');
      delete dst.env.MAGNET_TLS_DIR;
      const victim = join(dst.dir, 'victim');
      mkdirSync(victim);
      writeFileSync(join(victim, 'keep'), 'keep');
      symlinkSync(victim, join(dst.repo, 'link'));
      const r = sh(dst, 'restore.sh', [...restoreArgs(file), '--force']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /is refused.*not inside the checkout/);
      assert.equal(readFileSync(join(victim, 'keep'), 'utf8'), 'keep');
    });

    test('accepts a directory outside the checkout when the shell exports the same value', () => {
      const outside = join(base, 'tlsok-elsewhere');
      const file = backupWithTlsDirInEnv('tlsok', `MAGNET_TLS_DIR=${outside}`);
      const dst = makeInstall(base, 'tlsok-dst');
      assert.equal(
        spawnSync('git', ['-C', dst.repo, 'init', '-q'], { encoding: 'utf8' }).status,
        0,
      );
      dst.env.MAGNET_TLS_DIR = outside;
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(join(outside, 'ca/ca.key'), 'utf8'), CA_KEY);
    });

    test('prints the resolved directory, and says --force empties it, before it wipes', () => {
      const file = backupWithTlsDirInEnv('tlsprint', 'MAGNET_TLS_DIR=./certs/./prod/');
      const dst = makeInstall(base, 'tlsprint-dst');
      delete dst.env.MAGNET_TLS_DIR;
      const plain = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(plain.status, 0, plain.stderr);
      const resolved = join(realpathSync(dst.repo), 'certs/prod');
      assert.ok(plain.stderr.includes(`restore: TLS directory: ${resolved}\n`), plain.stderr);
      const forced = sh(dst, 'restore.sh', [...restoreArgs(file), '--force']);
      assert.equal(forced.status, 0, forced.stderr);
      assert.ok(
        forced.stderr.includes(`restore: TLS directory: ${resolved} (--force empties it`),
        forced.stderr,
      );
    });

    test('a .env without MAGNET_TLS_DIR still uses the shell value', () => {
      const src = makeInstall(base, 'tlsnone-src');
      seed(src);
      const out = join(src.dir, 'out');
      assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
      const file = backupIn(out);
      const dst = makeInstall(base, 'tlsnone-dst');
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(join(dst.tls, 'ca/ca.key'), 'utf8'), CA_KEY);
    });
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

  describe('erasure ledger (#179, D4)', () => {
    const H1 = 'a'.repeat(64);
    const H2 = 'b'.repeat(64);
    const backupOf = (name) => {
      const src = makeInstall(base, `${name}-src`);
      seed(src);
      const out = join(src.dir, 'out');
      assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
      return backupIn(out);
    };
    const restoreArgs = (file) => ['--identity', identity, '--sha256', sha256(file), file];
    const pendingFile = (inst) => join(inst.repo, 'deploy/rendered/erasure-pending');
    const writeLedger = (inst, content, mode = 0o600) => {
      writeFileSync(inst.env.MAGNET_ERASURE_LEDGER, content);
      chmodSync(inst.env.MAGNET_ERASURE_LEDGER, mode);
    };

    test('a ledger with entries restores, writes the pending marker and says so', () => {
      const file = backupOf('led1');
      const dst = makeInstall(base, 'led1-dst');
      writeFileSync(
        dst.env.MAGNET_ERASURE_LEDGER,
        `# completed erasures\n20261201T000000Z ${H1} req-1\n\n20261202T000000Z ${H2}\n`,
      );
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /2 completed erasure\(s\).*BEFORE the service takes traffic/);
      assert.match(r.stderr, /erasure-guard/);
      const marker = readFileSync(pendingFile(dst), 'utf8');
      assert.equal(marker, `20261201T000000Z ${H1} req-1\n20261202T000000Z ${H2}\n`);
      assert.equal(statSync(pendingFile(dst)).mode & 0o777, 0o600);
      assert.equal(
        readFileSync(join(dst.state, 'volumes/p_vault-data/sub/file'), 'utf8'),
        'vault storage',
      );
    });

    test('a restore with entries removes the progress note of reapply-erasures.sh (#179)', () => {
      const file = backupOf('led1b');
      const dst = makeInstall(base, 'led1b-dst');
      writeLedger(dst, `20261201T000000Z ${H1}\n`);
      mkdirSync(join(dst.repo, 'deploy/rendered'), { recursive: true });
      const note = join(dst.repo, 'deploy/rendered/erasure-reapplied');
      writeFileSync(note, `${H1} keycloak 20261203T000000Z\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(existsSync(note), false, 'the data came back, so the old note is stale');
      assert.equal(existsSync(pendingFile(dst)), true);
    });

    test('a restore removes a stale erasure-uids file of reapply-erasures.sh --store uids (#179)', () => {
      const file = backupOf('led1d');
      const dst = makeInstall(base, 'led1d-dst');
      writeLedger(dst, `20261201T000000Z ${H1}\n`);
      mkdirSync(join(dst.repo, 'deploy/rendered'), { recursive: true });
      const uids = join(dst.repo, 'deploy/rendered/erasure-uids');
      writeFileSync(uids, `${H1} 01ARZ3NDEKTSV4RRFFQ69G5FAV\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(existsSync(uids), false, 'the data came back, so the old user ids are stale');
      assert.equal(existsSync(pendingFile(dst)), true);
    });

    test('a restore with no ledger keeps the marker but removes a stale progress note (#179, infosec F3)', () => {
      const file = backupOf('led1c');
      const dst = makeInstall(base, 'led1c-dst');
      mkdirSync(join(dst.repo, 'deploy/rendered'), { recursive: true });
      writeFileSync(pendingFile(dst), `20261201T000000Z ${H1}\n`);
      const note = join(dst.repo, 'deploy/rendered/erasure-reapplied');
      writeFileSync(note, `${H1} keycloak 20261203T000000Z\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(existsSync(pendingFile(dst)), true, 'the marker is kept');
      assert.equal(existsSync(note), false, 'the note is stale after any restore');
    });

    test('no ledger file: a warning, no marker, the restore succeeds', () => {
      const file = backupOf('led2');
      const dst = makeInstall(base, 'led2-dst');
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /no erasure ledger at .*cannot be re-applied/);
      assert.equal(existsSync(pendingFile(dst)), false);
    });

    test('an empty ledger (comments only) leaves no marker and removes a stale one', () => {
      const file = backupOf('led3');
      const dst = makeInstall(base, 'led3-dst');
      writeLedger(dst, '# nothing yet\n\n');
      mkdirSync(join(dst.repo, 'deploy/rendered'), { recursive: true });
      writeFileSync(pendingFile(dst), `20250101T000000Z ${H1}\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(existsSync(pendingFile(dst)), false);
    });

    for (const [name, content] of [
      ['a short hash', `20261201T000000Z ${'a'.repeat(63)}\n`],
      ['an upper-case hash', `20261201T000000Z ${'A'.repeat(64)}\n`],
      ['a plain user id', '20261201T000000Z 01M6RDSP55V4WYJG6BJRYGCD4P\n'],
      ['a missing stamp', `${H1}\n`],
      ['an extra field', `20261201T000000Z ${H1} req-1 extra\n`],
    ]) {
      test(`a malformed ledger (${name}) stops the restore before anything is changed`, () => {
        const file = backupOf(`led-bad-${name.replace(/\W/g, '')}`);
        const dst = makeInstall(base, `led-bad-${name.replace(/\W/g, '')}-dst`);
        writeLedger(dst, `${content}20261202T000000Z ${H2}\n`);
        const r = sh(dst, 'restore.sh', restoreArgs(file));
        assert.equal(r.status, 1);
        assert.match(r.stderr, /erasure ledger .* 1 malformed line\(s\).*Nothing was changed/);
        assert.equal(existsSync(join(dst.state, 'volumes/p_vault-data')), false);
        assert.equal(existsSync(join(dst.repo, '.env')), false);
        assert.equal(existsSync(pendingFile(dst)), false);
      });
    }

    test('a ledger that is a symlink or a directory is refused', () => {
      const file = backupOf('led4');
      const dst = makeInstall(base, 'led4-dst');
      writeFileSync(join(dst.dir, 'real-ledger'), `20261201T000000Z ${H1}\n`);
      symlinkSync(join(dst.dir, 'real-ledger'), dst.env.MAGNET_ERASURE_LEDGER);
      let r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 1);
      assert.match(r.stderr, /not a regular file/);
      rmSync(dst.env.MAGNET_ERASURE_LEDGER);
      mkdirSync(dst.env.MAGNET_ERASURE_LEDGER);
      r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 1);
      assert.match(r.stderr, /not a regular file/);
      assert.equal(existsSync(join(dst.state, 'volumes/p_vault-data')), false);
    });

    test(
      'an unreadable ledger is refused, not read as empty',
      { skip: process.getuid?.() === 0 && 'root reads any file' },
      () => {
        const file = backupOf('led5');
        const dst = makeInstall(base, 'led5-dst');
        writeLedger(dst, `20261201T000000Z ${H1}\n`);
        chmodSync(dst.env.MAGNET_ERASURE_LEDGER, 0o000);
        const r = sh(dst, 'restore.sh', restoreArgs(file));
        assert.equal(r.status, 1);
        assert.match(r.stderr, /cannot read the erasure ledger/);
        assert.equal(existsSync(join(dst.state, 'volumes/p_vault-data')), false);
      },
    );

    test('an empty MAGNET_ERASURE_LEDGER warns that erasures cannot be re-applied', () => {
      const file = backupOf('led6');
      const dst = makeInstall(base, 'led6-dst');
      const r = sh(dst, 'restore.sh', restoreArgs(file), {
        env: { ...dst.env, MAGNET_ERASURE_LEDGER: '' },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /MAGNET_ERASURE_LEDGER is empty/);
    });

    test('a refused restore (stack running) writes no marker', () => {
      const file = backupOf('led7');
      const dst = makeInstall(base, 'led7-dst');
      writeLedger(dst, `20261201T000000Z ${H1}\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file), {
        env: { ...dst.env, FAKE_DOCKER_RUNNING: '1' },
      });
      assert.equal(r.status, 1);
      assert.equal(existsSync(pendingFile(dst)), false);
    });

    test('a missing ledger keeps an existing marker (M1) and says so', () => {
      const file = backupOf('led9');
      const dst = makeInstall(base, 'led9-dst');
      mkdirSync(join(dst.repo, 'deploy/rendered'), { recursive: true });
      writeFileSync(pendingFile(dst), `20250101T000000Z ${H1}\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /erasure-pending is kept: no ledger was read/);
      assert.equal(readFileSync(pendingFile(dst), 'utf8'), `20250101T000000Z ${H1}\n`);
    });

    test('an empty MAGNET_ERASURE_LEDGER keeps an existing marker (M1)', () => {
      const file = backupOf('led10');
      const dst = makeInstall(base, 'led10-dst');
      mkdirSync(join(dst.repo, 'deploy/rendered'), { recursive: true });
      writeFileSync(pendingFile(dst), `20250101T000000Z ${H1}\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file), {
        env: { ...dst.env, MAGNET_ERASURE_LEDGER: '' },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /is kept: no ledger was read/);
      assert.equal(readFileSync(pendingFile(dst), 'utf8'), `20250101T000000Z ${H1}\n`);
    });

    test('a failed restore with ledger entries still leaves the marker (L1)', () => {
      const file = backupOf('led11');
      const dst = makeInstall(base, 'led11-dst');
      writeLedger(dst, `20261201T000000Z ${H1}\n`);
      const real = join(dst.dir, 'bin/docker');
      const wrapped = readFileSync(real, 'utf8');
      writeFileSync(
        real,
        `#!/bin/sh\ncase " $* " in *" -xpf "*) echo 'fake-docker: extraction failed' >&2; exit 1 ;; esac\n${wrapped.replace('#!/bin/sh\n', '')}`,
      );
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.notEqual(r.status, 0);
      assert.equal(existsSync(pendingFile(dst)), true);
    });

    for (const [name, mode] of [
      ['group-writable', 0o660],
      ['world-writable', 0o606],
    ]) {
      test(`a ${name} ledger is refused before anything is changed (L3)`, () => {
        const file = backupOf(`led-mode-${name}`);
        const dst = makeInstall(base, `led-mode-${name}-dst`);
        writeLedger(dst, `20261201T000000Z ${H1}\n`, mode);
        const r = sh(dst, 'restore.sh', restoreArgs(file));
        assert.equal(r.status, 1);
        assert.match(r.stderr, /must not be group- or world-writable.*Nothing was changed/);
        assert.equal(existsSync(join(dst.state, 'volumes/p_vault-data')), false);
        assert.equal(existsSync(pendingFile(dst)), false);
      });
    }

    test('the ledger and the marker hold subject hashes only: no plaintext id reaches the output', () => {
      const file = backupOf('led8');
      const dst = makeInstall(base, 'led8-dst');
      writeLedger(dst, `20261201T000000Z ${H1} req-1\n`);
      const r = sh(dst, 'restore.sh', restoreArgs(file));
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout + r.stderr, new RegExp(H1));
    });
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

  const membersOf = (file) =>
    spawnSync('sh', ['-c', 'age -d -i "$1" "$2" | tar -tf -', 'sh', identity, file], {
      encoding: 'utf8',
    }).stdout.split('\n');
  const memberText = (file, name) =>
    spawnSync('sh', ['-c', 'age -d -i "$1" "$2" | tar -xOf - "$3"', 'sh', identity, file, name], {
      encoding: 'utf8',
    }).stdout;

  test('backup.sh writes files/VERSION: format, commit and the newest migration by file name (#1020 R3)', () => {
    const src = makeInstall(base, 'ver-src');
    seed(src);
    const git = (...a) => spawnSync('git', ['-C', src.repo, ...a], { encoding: 'utf8' });
    git('init', '-q');
    git('add', '-A');
    assert.equal(
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x').status,
      0,
    );
    const head = git('rev-parse', 'HEAD').stdout.trim();
    const out = join(src.dir, 'out');
    const r = sh(src, 'backup.sh', ['--out', out, '--recipient', pub]);
    assert.equal(r.status, 0, r.stderr);
    const file = backupIn(out);
    assert.ok(membersOf(file).includes('files/VERSION'));
    assert.equal(
      memberText(file, 'files/VERSION'),
      'magnet-backup-format=1\ncommit=' + head + '\nnewest-migration=0010_newer_thing.sql\n',
    );
    assert.match(r.stdout, /version marker: format 1, .* newest migration 0010_newer_thing\.sql/);
    assert.deepEqual(
      readdirSync(out).filter((n) => !n.startsWith('magnet-backup-')),
      [],
    );
  });

  test('backup.sh without a git checkout records commit=unknown; without migrations it refuses before stopping the stack', () => {
    const src = makeInstall(base, 'ver-nogit');
    seed(src);
    src.env.GIT_DIR = join(src.dir, 'no-such-git-dir');
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    assert.match(memberText(backupIn(out), 'files/VERSION'), /\ncommit=unknown\n/);

    const bare = makeInstall(base, 'ver-nomig');
    seed(bare);
    bare.env.FAKE_DOCKER_RUNNING = '1';
    rmSync(join(bare.repo, 'db'), { recursive: true });
    const r = sh(bare, 'backup.sh', ['--out', join(bare.dir, 'out'), '--recipient', pub]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no migration found/);
    assert.equal(existsSync(join(bare.dir, 'out')), false);
    assert.equal(calls(bare).includes('compose stop'), false, 'the stack must not be stopped');
  });

  test('restore reads files/VERSION but never writes it: a backup of this checkout restores', () => {
    const src = makeInstall(base, 'ver-rt-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);
    const dst = makeInstall(base, 'ver-rt-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /no files\/VERSION/);
    assert.equal(existsSync(join(dst.repo, 'VERSION')), false);
    assert.equal(existsSync(join(dst.repo, 'files')), false);
    assert.equal(existsSync(join(dst.tls, 'VERSION')), false);
    assert.equal(
      [...filesUnder(join(dst.state, 'volumes'))].some((f) => f.endsWith('/VERSION')),
      false,
    );
    assert.equal(readFileSync(join(dst.repo, '.env'), 'utf8'), ENV_SECRET + '\n');
  });

  function assertVersionRefused(
    name,
    marker,
    message,
    entries = { ...GOOD, 'files/VERSION': marker },
  ) {
    const file = craft(name, entries);
    for (const extra of [[], ['--force']]) {
      const dst = makeInstall(base, `vref-`);
      writeFileSync(join(dst.repo, '.env'), 'OLD=1\n');
      const r = sh(dst, 'restore.sh', [
        '--identity',
        identity,
        '--sha256',
        sha256(file),
        ...extra,
        file,
      ]);
      assert.notEqual(r.status, 0, ` : must be refused`);
      assert.match(r.stderr, message);
      assert.match(r.stderr, /Nothing was changed/);
      assert.equal(readFileSync(join(dst.repo, '.env'), 'utf8'), 'OLD=1\n');
      assert.deepEqual(readdirSync(dst.tls), []);
      assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume may be created');
      const runs = calls(dst).filter((c) => c.startsWith('run '));
      assert.equal(
        runs.every((c) => !c.includes(' -v ')),
        true,
        runs.join(' | '),
      );
      assert.equal(readdirSync(dst.repo).filter((n) => n.startsWith('.env.restore')).length, 0);
    }
  }

  test('restore refuses a backup whose newest migration is not in the checkout, also with --force (#1020 R3)', () => {
    assertVersionRefused(
      'newer-mig',
      'magnet-backup-format=1\ncommit=unknown\nnewest-migration=0011_from_the_future.sql\n',
      /newer release than this checkout.*0011_from_the_future\.sql is not in .*--force does not override/,
    );
  });

  test('restore compares by file name, not by number: an unknown name is refused even when it sorts lower', () => {
    assertVersionRefused(
      'unknown-name',
      'magnet-backup-format=1\ncommit=unknown\nnewest-migration=0003_not_here.sql\n',
      /0003_not_here\.sql is not in/,
    );
  });

  test('restore refuses a backup format newer than the script knows, also with --force', () => {
    assertVersionRefused(
      'newer-format',
      'magnet-backup-format=2\ncommit=unknown\nnewest-migration=0001_foundation.sql\n',
      /format 2, this restore\.sh knows format 1/,
    );
    assertVersionRefused(
      'newer-format-zeros',
      'magnet-backup-format=0000099\ncommit=unknown\nnewest-migration=0001_foundation.sql\n',
      /valid backup format number/,
    );
  });

  test('restore refuses a directory entry files/VERSION/ and a second entry, so the marker check cannot be skipped (#1020 I1)', () => {
    const stage = join(base, 'ver-dir-stage');
    mkdirSync(join(stage, 'files/repo'), { recursive: true });
    mkdirSync(join(stage, 'files/tls'), { recursive: true });
    mkdirSync(join(stage, 'volumes/vault-data'), { recursive: true });
    mkdirSync(join(stage, 'files/VERSION'));
    writeFileSync(join(stage, 'files/repo/.env'), 'A=1\n');
    writeFileSync(join(stage, 'files/tls/ca.crt'), 'crt');
    writeFileSync(join(stage, 'volumes/vault-data/data'), 'v');
    const tarFile = join(base, 'ver-dir.tar');
    const t = spawnSync('tar', [
      '-C',
      stage,
      '-cf',
      tarFile,
      'files/repo/.env',
      'files/tls',
      'volumes',
      'files/VERSION',
    ]);
    assert.equal(t.status, 0, String(t.stderr));
    const file = join(base, 'ver-dir.tar.age');
    assert.equal(spawnSync('age', ['-r', pub, '-o', file, tarFile]).status, 0);
    const dst = makeInstall(base, 'ver-dir-dst');
    const r = sh(dst, 'restore.sh', [
      '--identity',
      identity,
      '--sha256',
      sha256(file),
      '--force',
      file,
    ]);
    assert.notEqual(r.status, 0, 'a files/VERSION directory must not skip the marker check');
    assert.match(
      r.stderr,
      /valid backup format number|cannot read files\/VERSION|more than one files\/VERSION/,
    );
    assert.match(r.stderr, /Nothing was changed/);
    assert.equal(existsSync(join(dst.repo, '.env')), false);
    assert.deepEqual(readdirSync(dst.tls), []);
    assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume may be created');
  });

  test('every migration file name in the repository matches the marker pattern, so a backup of this checkout restores (#1020 N1)', () => {
    const pattern = /^[0-9]{4}_[A-Za-z0-9_.-]+\.sql$/;
    const sqlFiles = readdirSync(join(repoRoot, 'db/migrations')).filter((n) => n.endsWith('.sql'));
    assert.ok(sqlFiles.length > 0);
    assert.deepEqual(
      sqlFiles.filter((n) => !pattern.test(n)),
      [],
    );
    for (const script of ['backup.sh', 'restore.sh']) {
      const text = readFileSync(join(repoRoot, 'deploy/backup', script), 'utf8');
      assert.ok(text.includes('^[0-9]{4}_[A-Za-z0-9_.-]+\\.sql$'), ` uses the pattern`);
    }
  });

  test('restore refuses a malformed or hostile files/VERSION', () => {
    assertVersionRefused('empty', '', /valid backup format number/);
    assertVersionRefused(
      'no-migration',
      'magnet-backup-format=1\ncommit=unknown\n',
      /valid newest migration name/,
    );
    assertVersionRefused(
      'traversal',
      'magnet-backup-format=1\ncommit=x\nnewest-migration=../../../etc/passwd\n',
      /valid newest migration name/,
    );
    assertVersionRefused(
      'not-sql',
      'magnet-backup-format=1\ncommit=x\nnewest-migration=0001_foundation.sql/../x\n',
      /valid newest migration name/,
    );
  });

  test('restore restores a backup of an older release (its newest migration is in the checkout)', () => {
    const file = craft('older', {
      ...GOOD,
      'files/VERSION':
        'magnet-backup-format=1\ncommit=0123456789abcdef0123456789abcdef01234567\nnewest-migration=0002_registry.sql\n',
    });
    const dst = makeInstall(base, 'older-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dst.repo, '.env'), 'utf8'), 'A=1\n');
    assert.equal(existsSync(join(dst.repo, 'files')), false);
  });

  test('restore restores a backup without files/VERSION, with a warning (#1020 R3)', () => {
    const file = craft('nomarker', GOOD);
    const dst = makeInstall(base, 'nomarker-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING: this backup has no files\/VERSION/);
    assert.equal(readFileSync(join(dst.repo, '.env'), 'utf8'), 'A=1\n');
  });

  test('an old restore.sh (without the allow-list entry) refuses a new archive as an unexpected member', () => {
    const src = makeInstall(base, 'oldrestore-src');
    seed(src);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const file = backupIn(out);
    const dst = makeInstall(base, 'oldrestore-dst');
    const script = join(dst.repo, 'deploy/backup/restore.sh');
    const old = readFileSync(script, 'utf8').replace('|files/VERSION', '');
    assert.notEqual(old, readFileSync(script, 'utf8'));
    writeFileSync(script, old);
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /unexpected member 'files\/VERSION'/);
    assert.equal(existsSync(join(dst.state, 'volumes')), false);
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
    const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', 'age1pq1notarealrecipientkey']);
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(out), []);
    assert.ok(calls(inst).includes('compose start'), 'stack must be started again');
  });

  const hasFlock = spawnSync('flock', ['--version']).status === 0;
  test(
    'a second backup.sh in the same --out stops before the stack is touched, and works once the first is done (#1108)',
    { skip: !hasFlock },
    async () => {
      const inst = makeInstall(base, 'flock');
      seed(inst);
      inst.env.FAKE_DOCKER_RUNNING = '1';
      const out = join(inst.dir, 'out');
      mkdirSync(out, { recursive: true });
      const holder = spawn(
        'sh',
        ['-c', 'exec 7< "$1" && flock -n 7 && echo locked && exec sleep 60', 'sh', out],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      try {
        await new Promise((resolve, reject) => {
          holder.once('error', reject);
          holder.stdout.once('data', resolve);
        });
        writeFileSync(join(out, 'magnet-backup-20200101T000000Z.tar.age.partial'), 'being written');
        const r = sh(inst, 'backup.sh', ['--out', out, '--recipient', pub, '--keep', '2']);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /another backup\.sh is running in /);
        assert.equal(calls(inst).includes('compose stop'), false, 'the stack was not stopped');
        assert.deepEqual(readdirSync(out), ['magnet-backup-20200101T000000Z.tar.age.partial']);
      } finally {
        holder.kill();
        await new Promise((resolve) => holder.once('close', resolve));
      }
      const again = sh(inst, 'backup.sh', ['--out', out, '--recipient', pub]);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(
        readdirSync(out).includes('.backup.lock'),
        false,
        'no lock file is left in --out',
      );
    },
  );

  const renameProject = (inst, to) => {
    const dir = join(inst.state, 'volumes');
    for (const v of readdirSync(dir))
      renameSync(join(dir, v), join(dir, v.replace(/^p_/, to + '_')));
  };
  const envProject = (inst, name) => {
    writeFileSync(
      join(inst.repo, '.env'),
      [ENV_SECRET, `COMPOSE_PROJECT_NAME=` + name, ''].join('\n'),
    );
    delete inst.env.COMPOSE_PROJECT_NAME;
  };

  test('backup.sh takes the Compose project from .env when the environment has none', () => {
    const inst = makeInstall(base, 'proj-env-backup');
    seed(inst);
    renameProject(inst, 'zed');
    envProject(inst, 'zed');
    const r = sh(inst, 'backup.sh', ['--out', join(inst.dir, 'out'), '--recipient', pub]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls(inst).includes('volume inspect zed_vault-data'));
  });

  test('backup.sh accepts an environment value equal to the one in .env', () => {
    const inst = makeInstall(base, 'proj-same-backup');
    seed(inst);
    renameProject(inst, 'zed');
    envProject(inst, 'zed');
    inst.env.COMPOSE_PROJECT_NAME = 'zed';
    const r = sh(inst, 'backup.sh', ['--out', join(inst.dir, 'out'), '--recipient', pub]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls(inst).includes('volume inspect zed_vault-data'));
  });

  test('backup.sh warns when the environment names a project and .env names none', () => {
    const inst = makeInstall(base, 'proj-warn-backup');
    seed(inst);
    renameProject(inst, 'zed');
    inst.env.COMPOSE_PROJECT_NAME = 'zed';
    const r = sh(inst, 'backup.sh', ['--out', join(inst.dir, 'out'), '--recipient', pub]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /backup: warning: COMPOSE_PROJECT_NAME is 'zed' in the environment/);
    assert.match(r.stderr, /directory-name default 'p'/);
    assert.ok(calls(inst).includes('volume inspect zed_vault-data'));
  });

  test('backup.sh does not warn when the environment value is the directory name and .env names none', () => {
    const inst = makeInstall(base, 'proj-nowarn-backup');
    seed(inst);
    const r = sh(inst, 'backup.sh', ['--out', join(inst.dir, 'out'), '--recipient', pub]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /warning: COMPOSE_PROJECT_NAME/);
  });

  test('backup.sh refuses an environment value that differs from .env before docker runs', () => {
    const inst = makeInstall(base, 'proj-win-backup');
    seed(inst);
    envProject(inst, 'zed');
    inst.env.COMPOSE_PROJECT_NAME = 'p';
    const r = sh(inst, 'backup.sh', ['--out', join(inst.dir, 'out'), '--recipient', pub]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /'p' in the environment but 'zed'/);
    assert.match(r.stderr, /unset COMPOSE_PROJECT_NAME/);
    assert.equal(existsSync(join(inst.state, 'calls.log')), false);
    assert.equal(existsSync(join(inst.dir, 'out')), false);
  });

  const projectsSeen = (inst) =>
    existsSync(join(inst.state, 'projects.log'))
      ? readFileSync(join(inst.state, 'projects.log'), 'utf8').split('\n').filter(Boolean)
      : [];

  test('backup.sh passes its Compose project to every docker compose call', () => {
    const inst = makeInstall(base, 'proj-p-backup');
    seed(inst);
    renameProject(inst, 'zed');
    envProject(inst, 'zed');
    inst.env.FAKE_DOCKER_RUNNING = '1';
    const r = sh(inst, 'backup.sh', ['--out', join(inst.dir, 'out'), '--recipient', pub]);
    assert.equal(r.status, 0, r.stderr);
    const compose = calls(inst).filter((c) => c.startsWith('compose '));
    assert.deepEqual(
      compose.map((c) => c.split(' ')[1]),
      ['ps', 'stop', 'start'],
    );
    assert.deepEqual(projectsSeen(inst), ['project zed', 'project zed', 'project zed']);
  });

  test('restore.sh checks that the stack is stopped in the project of the .env in the checkout', () => {
    const archive = archiveWithProject('proj-run-src', 'zed');
    const dst = makeInstall(base, 'proj-run-dst');
    envProject(dst, 'old');
    const r = restoreArchive(dst, archive);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(projectsSeen(dst).slice(0, 1), ['project old']);
    assert.deepEqual(projectsSeen(dst).slice(-1), ['project zed']);
  });

  test('restore.sh refuses while the stack of the project in .env is running', () => {
    const archive = archiveWithProject('proj-run2-src', 'zed');
    const dst = makeInstall(base, 'proj-run2-dst');
    envProject(dst, 'old');
    dst.env.FAKE_DOCKER_RUNNING = '1';
    const r = restoreArchive(dst, archive);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /stack is running; stop it first \(docker compose -p old stop\)/);
    assert.deepEqual(createdVolumes(dst), []);
  });

  const archiveWithProject = (name, project) => {
    const src = makeInstall(base, name);
    seed(src);
    renameProject(src, project);
    envProject(src, project);
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    return backupIn(out);
  };
  const restoreArchive = (dst, archive) =>
    sh(dst, 'restore.sh', ['--identity', identity, '--skip-checksum', '--force', archive]);
  const createdVolumes = (inst) =>
    calls(inst)
      .filter((c) => c.startsWith('volume create '))
      .map((c) => c.slice('volume create '.length));

  test('restore.sh takes the Compose project from the .env in the archive when the environment has none', () => {
    const archive = archiveWithProject('proj-arch-src', 'zed');
    const dst = makeInstall(base, 'proj-arch-dst');
    delete dst.env.COMPOSE_PROJECT_NAME;
    const r = restoreArchive(dst, archive);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls(dst).includes('volume create zed_vault-data'));
    assert.deepEqual(
      createdVolumes(dst).filter((v) => !v.startsWith('zed_')),
      [],
    );
  });

  test('restore.sh: the .env in the archive wins over the .env already in the checkout', () => {
    const archive = archiveWithProject('proj-old-src', 'zed');
    const dst = makeInstall(base, 'proj-old-dst');
    envProject(dst, 'old');
    const r = restoreArchive(dst, archive);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls(dst).includes('volume create zed_vault-data'));
    assert.deepEqual(
      createdVolumes(dst).filter((v) => !v.startsWith('zed_')),
      [],
    );
    assert.match(readFileSync(join(dst.repo, '.env'), 'utf8'), /COMPOSE_PROJECT_NAME=zed/);
  });

  test('restore.sh refuses a bad Compose project name in the archive before any volume is created', () => {
    const archive = archiveWithProject('proj-bad-src', 'Bad Name');
    const dst = makeInstall(base, 'proj-bad-dst');
    delete dst.env.COMPOSE_PROJECT_NAME;
    const r = restoreArchive(dst, archive);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not a plain name/);
    assert.deepEqual(createdVolumes(dst), []);
  });

  test('restore.sh accepts an environment value equal to the one in the archive .env', () => {
    const archive = archiveWithProject('proj-same-src', 'zed');
    const dst = makeInstall(base, 'proj-same-dst');
    dst.env.COMPOSE_PROJECT_NAME = 'zed';
    const r = restoreArchive(dst, archive);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls(dst).includes('volume create zed_vault-data'));
  });

  test('restore.sh warns when the environment names a project and the archive .env names none', () => {
    const bare = makeInstall(base, 'proj-warn-bare-src');
    seed(bare);
    const out = join(bare.dir, 'out');
    assert.equal(sh(bare, 'backup.sh', ['--out', out, '--recipient', pub]).status, 0);
    const dst = makeInstall(base, 'proj-warn-dst');
    dst.env.COMPOSE_PROJECT_NAME = 'q';
    const r = restoreArchive(dst, backupIn(out));
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stderr,
      /restore: warning: COMPOSE_PROJECT_NAME is 'q' in the environment and the \.env of this checkout sets none/,
    );
    assert.match(
      r.stderr,
      /restore: warning: COMPOSE_PROJECT_NAME is 'q' in the environment and the \.env of this archive sets none/,
    );
  });

  test('restore.sh refuses an environment value that differs from the archive .env before any volume is created', () => {
    const archive = archiveWithProject('proj-win-src', 'zed');
    const dst = makeInstall(base, 'proj-win-dst');
    dst.env.COMPOSE_PROJECT_NAME = 'q';
    const r = restoreArchive(dst, archive);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /'q' in the environment but 'zed' in the \.env of this archive/);
    assert.deepEqual(createdVolumes(dst), []);
  });

  test('restore.sh refuses an environment value that differs from the .env in the checkout before anything else', () => {
    const archive = archiveWithProject('proj-co-src', 'zed');
    const dst = makeInstall(base, 'proj-co-dst');
    envProject(dst, 'old');
    dst.env.COMPOSE_PROJECT_NAME = 'zed';
    const r = restoreArchive(dst, archive);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /'zed' in the environment but 'old' in the \.env of this checkout/);
    assert.equal(existsSync(join(dst.state, 'calls.log')), false);
    assert.deepEqual(projectsSeen(dst), []);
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
    assert.match(r.stderr, /--light/, 'the error names the light option');
  });

  const LIGHT_GONE = ['minio-data', 'computer-runtime-state', 'computer-runtime-cold-tier'];
  const dropLightVolumes = (inst) => {
    for (const v of LIGHT_GONE) rmSync(join(inst.state, `volumes/p_${v}`), { recursive: true });
  };

  test('the cold-tier volume is never saved, with or without --light, and the backup says so (#11)', () => {
    const src = makeInstall(base, 'cold-src');
    seed(src);
    writeFileSync(join(src.state, 'volumes', 'p_' + COLD_TIER, 'archive'), 'GUEST-MEMORY-MARKER');
    const out = join(src.dir, 'out');
    const b = sh(src, 'backup.sh', ['--out', out, '--recipient', pub]);
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, new RegExp(`p_${COLD_TIER} is not backed up on purpose`));
    const members = membersOf(backupIn(out));
    assert.equal(
      members.some((m) => m.includes(COLD_TIER)),
      false,
      'no cold-tier member',
    );
    assert.ok(
      members.some((m) => m.startsWith('volumes/computer-runtime-state')),
      'the state volume is saved',
    );
    rmSync(join(src.state, 'volumes', 'p_' + COLD_TIER), { recursive: true });
    const light = sh(src, 'backup.sh', [
      '--out',
      join(src.dir, 'out2'),
      '--recipient',
      pub,
      '--light',
    ]);
    assert.equal(light.status, 0, light.stderr);
    assert.doesNotMatch(light.stdout, /not backed up on purpose/);
  });

  test('--light backs up a stack without the object store and computer volumes, and restore does not create them (#1017)', () => {
    const src = makeInstall(base, 'light-src');
    seed(src);
    dropLightVolumes(src);
    src.env.FAKE_DOCKER_RUNNING = '1';
    const out = join(src.dir, 'out');
    const b = sh(src, 'backup.sh', ['--out', out, '--recipient', pub, '--light']);
    assert.equal(b.status, 0, b.stderr);
    for (const v of LIGHT_GONE.filter((v) => v !== COLD_TIER))
      assert.match(b.stdout, new RegExp(`no volume p_${v}, skipped`));
    assert.doesNotMatch(b.stdout, /cold-tier, skipped/);
    const file = backupIn(out);

    const dst = makeInstall(base, 'light-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    const read = (rel) => readFileSync(join(dst.state, 'volumes', rel), 'utf8');
    assert.equal(read('p_vault-init-data/unseal-key'), UNSEAL);
    assert.equal(read('p_postgres18-data/PG_VERSION'), '18\n');
    const created = calls(dst)
      .filter((c) => c.startsWith('volume create '))
      .map((c) => c.slice(14))
      .sort();
    assert.deepEqual(
      created,
      BACKED_UP.filter((v) => !LIGHT_GONE.includes(v))
        .map((v) => 'p_' + v)
        .sort(),
    );
    for (const v of LIGHT_GONE)
      assert.equal(existsSync(join(dst.state, 'volumes', `p_${v}`)), false, v);
  });

  test('a light backup restored onto a host with the full-stack volumes stops, or with --force empties them (#1097)', () => {
    const src = makeInstall(base, 'light-force-src');
    seed(src);
    dropLightVolumes(src);
    src.env.FAKE_DOCKER_RUNNING = '1';
    const out = join(src.dir, 'out');
    assert.equal(sh(src, 'backup.sh', ['--out', out, '--recipient', pub, '--light']).status, 0);
    const file = backupIn(out);
    const args = ['--identity', identity, '--sha256', sha256(file), file];

    const dst = makeInstall(base, 'light-force-dst');
    seed(dst);
    for (const v of LIGHT_GONE) {
      mkdirSync(join(dst.state, 'volumes', `p_${v}`), { recursive: true });
      writeFileSync(join(dst.state, 'volumes', `p_${v}`, 'old'), 'OLD');
    }
    const refused = sh(dst, 'restore.sh', args);
    assert.notEqual(refused.status, 0);
    for (const v of LIGHT_GONE) assert.match(refused.stderr, new RegExp(`volume ${v}`), v);
    for (const v of LIGHT_GONE)
      assert.equal(readFileSync(join(dst.state, 'volumes', `p_${v}`, 'old'), 'utf8'), 'OLD', v);

    const forced = sh(dst, 'restore.sh', [...args.slice(0, 4), '--force', file]);
    assert.equal(forced.status, 0, forced.stderr);
    for (const v of LIGHT_GONE) {
      assert.equal(
        existsSync(join(dst.state, 'volumes', `p_${v}`, 'old')),
        false,
        `${v} was emptied`,
      );
      assert.match(forced.stderr, new RegExp(`no ${v} but the volume p_${v} exists`));
    }
    assert.equal(
      readFileSync(join(dst.state, 'volumes/p_vault-init-data/unseal-key'), 'utf8'),
      UNSEAL,
    );
  });

  test('--light still backs up the light volumes that exist, and still stops on a missing core volume (#1017)', () => {
    const inst = makeInstall(base, 'light-partial');
    seed(inst);
    writeFileSync(join(inst.state, 'volumes/p_minio-data/marker'), 'kept');
    rmSync(join(inst.state, 'volumes/p_computer-runtime-state'), { recursive: true });
    const out = join(inst.dir, 'out');
    const b = sh(inst, 'backup.sh', ['--out', out, '--recipient', pub, '--light']);
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, /no volume p_computer-runtime-state, skipped/);
    assert.doesNotMatch(b.stdout, /p_minio-data, skipped/);
    const dst = makeInstall(base, 'light-partial-dst');
    const file = backupIn(out);
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dst.state, 'volumes/p_minio-data/marker'), 'utf8'), 'kept');
    assert.equal(existsSync(join(dst.state, 'volumes/p_computer-runtime-state')), false);

    const core = makeInstall(base, 'light-core');
    seed(core);
    rmSync(join(core.state, 'volumes/p_vault-data'), { recursive: true });
    core.env.FAKE_DOCKER_RUNNING = '1';
    const c = sh(core, 'backup.sh', [
      '--out',
      join(core.dir, 'out'),
      '--recipient',
      pub,
      '--light',
    ]);
    assert.notEqual(c.status, 0);
    assert.match(c.stderr, /volume p_vault-data not found/);
    assert.equal(calls(core).includes('compose stop'), false);
  });

  function craft(name, entries, { hardlinkTo } = {}) {
    const dir = join(base, `craft-${name}`);
    const stage = join(dir, 'stage');
    mkdirSync(stage, { recursive: true });
    const names = [];
    for (const [rel, what] of Object.entries(entries)) {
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

  const filler = (prefix, count, width) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`${prefix}${String(i).padStart(width, '0')}`, '']),
    );

  test('restore refuses a link that comes first in a long member list, in every kind of allowed path', () => {
    for (const [name, link] of [
      ['volume', 'volumes/vault-data/0'],
      ['tls', 'files/tls/0'],
      ['vm', 'files/repo/.agent-vm-image/0'],
    ])
      assertRefused(
        `long-link-${name}`,
        craft(`long-link-${name}`, {
          [link]: { link: '/etc' },
          ...filler('volumes/vault-data/f', 2500, 4),
          ...GOOD,
        }),
        /links, devices or other special members/,
      );
  });

  test('restore checks files/VERSION when it comes first in a long member list', () => {
    const marker =
      'magnet-backup-format=1\ncommit=unknown\nnewest-migration=0011_from_the_future.sql\n';
    assertVersionRefused('long-version', marker, /newer release than this checkout/, {
      'files/VERSION': marker,
      ...filler('files/repo/.agent-vm-image/', 2500, 180),
      ...GOOD,
    });
  });

  test('restore puts back every part of a backup with a long member list', () => {
    const src = makeInstall(base, 'long-src');
    seed(src);
    const last = 'f'.padEnd(180, '9');
    for (const v of ['minio-data', 'computer-runtime-state', 'vault-data'])
      for (const rel of Object.keys(filler('f', 1500, 179)))
        writeFileSync(join(src.state, 'volumes', `p_${v}`, rel), '');
    mkdirSync(join(src.repo, '.agent-vm-image'));
    for (const rel of [...Object.keys(filler('f', 1500, 179)), last])
      writeFileSync(join(src.repo, '.agent-vm-image', rel), 'vm');
    mkdirSync(join(src.state, 'volumes/p_proxy-data'), { recursive: true });
    writeFileSync(join(src.state, 'volumes/p_proxy-data/cert'), 'cert');
    const out = join(src.dir, 'out');
    const b = sh(src, 'backup.sh', ['--out', out, '--recipient', pub]);
    assert.equal(b.status, 0, b.stderr);
    const file = backupIn(out);
    const dst = makeInstall(base, 'long-dst');
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /this backup has no/);
    const count = (dir) => readdirSync(dir).filter((n) => n.length === 180).length;
    for (const v of ['minio-data', 'computer-runtime-state', 'vault-data'])
      assert.equal(count(join(dst.state, 'volumes', `p_${v}`)), 1500, v);
    assert.equal(count(join(dst.repo, '.agent-vm-image')), 1501);
    assert.equal(readFileSync(join(dst.state, 'volumes/p_proxy-data/cert'), 'utf8'), 'cert');
    assert.equal(readFileSync(join(dst.tls, 'ca/ca.key'), 'utf8'), CA_KEY);
  });

  test('restore finds the old light volumes of this install in a long volume list', () => {
    const file = craft('long-volumes', GOOD);
    const dst = makeInstall(base, 'long-volumes-dst');
    for (const v of ['minio-data', 'computer-runtime-state', 'computer-runtime-cold-tier']) {
      mkdirSync(join(dst.state, 'volumes', `p_${v}`), { recursive: true });
      writeFileSync(join(dst.state, 'volumes', `p_${v}`, 'old'), 'OLD');
    }
    for (const rel of Object.keys(filler('q_', 2500, 180)))
      mkdirSync(join(dst.state, 'volumes', rel));
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.notEqual(r.status, 0);
    for (const v of ['minio-data', 'computer-runtime-state', 'computer-runtime-cold-tier'])
      assert.match(r.stderr, new RegExp(`no ${v} but the volume p_${v} exists`));
    assert.match(r.stderr, /not empty, nothing changed/);
  });

  test('restore prints the classical-recipient note also when age-inspect prints a long report', () => {
    const file = craft('long-inspect', GOOD);
    const dst = makeInstall(base, 'long-inspect-dst');
    const report = join(dst.dir, 'report.json');
    writeFileSync(report, `{\n"postquantum": "no",\n${'"x": "y",\n'.repeat(50_000)}}\n`);
    const stub = join(dst.dir, 'bin/age-inspect');
    writeFileSync(stub, `#!/bin/sh\ncat "${report}"\n`);
    chmodSync(stub, 0o755);
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /not post-quantum/);
  });

  test('restore stops when a member check cannot run, instead of reading that as no match', () => {
    const file = craft('grep-fails', GOOD);
    const dst = makeInstall(base, 'grep-fails-dst');
    const stub = join(dst.dir, 'bin/grep');
    writeFileSync(stub, '#!/bin/sh\ncat > /dev/null\nexit 2\n');
    chmodSync(stub, 0o755);
    const r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', sha256(file), file]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /failed to run\. No data was restored/);
    assert.equal(existsSync(join(dst.state, 'volumes')), false, 'no volume may be created');
    assert.equal(existsSync(join(dst.repo, '.env')), false);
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
    const evil = craft('swap', { ...GOOD, 'files/repo/docker-compose.yml': 'x' });
    r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256', good, evil]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /sha256 mismatch/);
    r = sh(dst, 'restore.sh', ['--identity', identity, '--sha256-file', `${file}.sha256`, file]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(dst.repo, 'docker-compose.yml')), false);
    assert.equal(good, sha256(file));
  });

  describe('--keep N rotation (#1020, S7 items 17-20)', () => {
    const OLD = (n) => `magnet-backup-2020010${n}T000000Z.tar.age`;
    const STAMPED = /^magnet-backup-\d{8}T\d{6}Z\.tar\.age$/;
    const withOld = (name, count) => {
      const inst = makeInstall(base, name);
      seed(inst);
      const out = join(inst.dir, 'out');
      mkdirSync(out, { recursive: true });
      for (let n = 1; n <= count; n++) {
        writeFileSync(join(out, OLD(n)), `old ${n}`);
        writeFileSync(join(out, `${OLD(n)}.sha256`), `sum  ${OLD(n)}\n`);
      }
      return { inst, out };
    };
    const run = (inst, out, ...more) =>
      sh(inst, 'backup.sh', ['--out', out, '--recipient', pub, ...more]);
    const names = (out) => readdirSync(out).sort();
    const archives = (out) => names(out).filter((n) => n.endsWith('.tar.age'));

    test('keeps the newest N, deletes older backups with their .sha256 and touches nothing else', () => {
      const { inst, out } = withOld('rot-basic', 5);
      writeFileSync(join(out, 'notes.txt'), 'mine');
      writeFileSync(join(out, 'magnet-backup-2020.tar.age'), 'not a stamp');
      writeFileSync(join(out, 'magnet-backup-20200101T000000Z.tar.age.bak'), 'copy');
      mkdirSync(join(out, 'magnet-backup-20190101T000000Z.tar.age'));
      writeFileSync(join(dirname(out), 'target'), 'outside');
      symlinkSync(
        join(dirname(out), 'target'),
        join(out, 'magnet-backup-20180101T000000Z.tar.age'),
      );
      const r = run(inst, out, '--keep', '3');
      assert.equal(r.status, 0, r.stderr);
      const left = names(out);
      assert.equal(
        left.filter((n) => STAMPED.test(n)).length,
        5,
        `3 kept + a symlink + a directory: ${left}`,
      );
      assert.ok(left.includes(OLD(5)) && left.includes(OLD(4)), 'the two newest old ones stay');
      for (const n of [1, 2, 3]) {
        assert.equal(left.includes(OLD(n)), false, `${OLD(n)} rotated out`);
        assert.equal(left.includes(`${OLD(n)}.sha256`), false, `${OLD(n)}.sha256 rotated out`);
      }
      for (const other of [
        'notes.txt',
        'magnet-backup-2020.tar.age',
        'magnet-backup-20200101T000000Z.tar.age.bak',
        'magnet-backup-20190101T000000Z.tar.age',
        'magnet-backup-20180101T000000Z.tar.age',
      ]) {
        assert.ok(left.includes(other), `${other} is not a backup of ours and stays`);
      }
      assert.equal(readFileSync(join(dirname(out), 'target'), 'utf8'), 'outside');
    });

    test('never deletes the newest backup or the rollback target of update.log, and never goes below N', () => {
      const { inst, out } = withOld('rot-target', 5);
      writeFileSync(
        join(out, 'update.log'),
        `20200101T000000Z pre-update file=${OLD(1)} sha256=aa commit=abc to=def\n`,
      );
      const r = run(inst, out, '--keep', '2');
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`keeping ${OLD(1)}: the pre-update backup`));
      const left = archives(out);
      assert.equal(left.length, 3, `2 newest + the rollback target: ${left}`);
      assert.ok(left.includes(OLD(1)) && left.includes(OLD(5)));
      assert.ok(existsSync(join(out, `${OLD(1)}.sha256`)), 'the target keeps its checksum');

      const few = withOld('rot-few', 1);
      assert.equal(run(few.inst, few.out, '--keep', '5').status, 0);
      assert.equal(archives(few.out).length, 2, 'nothing deleted');
    });

    test('an update.log record that names no backup file stops the rotation without deleting anything', () => {
      const { inst, out } = withOld('rot-badlog', 4);
      writeFileSync(
        join(out, 'update.log'),
        '20200101T000000Z pre-update file=../../etc/passwd sha256=aa\n',
      );
      const r = run(inst, out, '--keep', '2');
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /names no backup file; nothing was rotated/);
      for (let n = 1; n <= 4; n++) assert.ok(existsSync(join(out, OLD(n))), OLD(n));
    });

    const unreadableLog = (label, makeLog) => {
      const { inst, out } = withOld(`rot-${label}`, 4);
      writeFileSync(join(out, 'notes.txt'), 'mine');
      mkdirSync(join(out, '.magnet-restore.OLD123'));
      const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
      utimesSync(join(out, '.magnet-restore.OLD123'), old, old);
      makeLog(join(out, 'update.log'), out);
      const r = run(inst, out, '--keep', '2');
      assert.notEqual(r.status, 0, 'the run does not report a clean rotation');
      assert.match(r.stderr, /update\.log cannot be read; nothing was rotated/);
      for (let n = 1; n <= 4; n++) {
        assert.ok(existsSync(join(out, OLD(n))), `${OLD(n)} kept`);
        assert.ok(existsSync(join(out, `${OLD(n)}.sha256`)), `${OLD(n)}.sha256 kept`);
      }
      assert.ok(existsSync(join(out, '.magnet-restore.OLD123')), 'no cleanup either');
      assert.equal(archives(out).length, 5, 'the new backup itself is complete and stays');
    };

    test('an update.log that exists but cannot be read (mode 000) stops the rotation without deleting anything', (t) => {
      if (process.getuid?.() === 0) return t.skip('root can read a mode 000 file');
      unreadableLog('mode000', (p) => {
        writeFileSync(
          p,
          `20200101T000000Z pre-update file=${OLD(1)} sha256=aa commit=abc to=def\n`,
        );
        chmodSync(p, 0o000);
      });
    });

    test('an update.log that is a directory or a dangling symlink stops the rotation without deleting anything', () => {
      unreadableLog('logdir', (p) => mkdirSync(p));
      unreadableLog('logdangling', (p) => symlinkSync(join(dirname(p), 'no-such-log'), p));
    });

    test('a backup that fails deletes nothing', () => {
      const { inst, out } = withOld('rot-fail', 4);
      rmSync(join(inst.state, 'volumes/p_vault-data'), { recursive: true });
      const r = run(inst, out, '--keep', '2');
      assert.notEqual(r.status, 0);
      for (let n = 1; n <= 4; n++) assert.ok(existsSync(join(out, OLD(n))), OLD(n));
    });

    test('--keep needs a whole number of at least 2, checked before anything is touched', () => {
      const { inst, out } = withOld('rot-arg', 3);
      for (const bad of ['1', '0', '-3', 'x', '', '2.5']) {
        const r = run(inst, out, '--keep', bad);
        assert.notEqual(r.status, 0, bad);
        assert.match(r.stderr, /--keep needs/, bad);
      }
      assert.notEqual(run(inst, out, '--keep').status, 0);
      assert.equal(names(out).length, 6);
    });

    test('without --keep nothing is rotated', () => {
      const { inst, out } = withOld('rot-none', 4);
      assert.equal(run(inst, out).status, 0);
      assert.equal(archives(out).length, 5);
    });

    describe('--max-age-days D (retention limit, #178)', () => {
      const AGO = (days, extra = 0) =>
        `magnet-backup-${new Date(Date.now() - days * 86400e3 - extra * 1000)
          .toISOString()
          .replace(/[-:]/g, '')
          .replace(/\.\d{3}/, '')}.tar.age`;
      const put = (out, name) => {
        writeFileSync(join(out, name), 'x');
        writeFileSync(join(out, `${name}.sha256`), `sum  ${name}\n`);
      };
      const fresh = (label, ...ages) => {
        const { inst: i, out } = withOld(label, 0);
        const files = ages.map((a) => AGO(a));
        for (const f of files) put(out, f);
        return { inst: i, out, files };
      };

      test('deletes backups older than D days by the name, with their .sha256, and keeps the younger ones and the new one', () => {
        const { inst, out, files } = fresh('age-basic', 31, 40, 29, 5);
        writeFileSync(join(out, 'notes.txt'), 'mine');
        const r = run(inst, out, '--max-age-days', '30');
        assert.equal(r.status, 0, r.stderr);
        const left = names(out);
        for (const old of [files[0], files[1]]) {
          assert.equal(left.includes(old), false, `${old} expired`);
          assert.equal(left.includes(`${old}.sha256`), false, `${old}.sha256 expired`);
          assert.match(r.stdout, new RegExp(`rotated out ${old}`));
        }
        for (const young of [files[2], files[3]]) assert.ok(left.includes(young), young);
        assert.ok(left.includes('notes.txt'));
        assert.equal(archives(out).length, 3, '2 younger + the new backup');
      });

      test('age comes from the name, not the mtime', () => {
        const { inst, out, files } = fresh('age-mtime', 40, 1);
        const recent = new Date();
        utimesSync(join(out, files[0]), recent, recent);
        const longAgo = new Date(Date.now() - 90 * 86400e3);
        utimesSync(join(out, files[1]), longAgo, longAgo);
        assert.equal(run(inst, out, '--max-age-days', '30').status, 0);
        assert.equal(existsSync(join(out, files[0])), false);
        assert.ok(existsSync(join(out, files[1])));
      });

      test('the rollback target is exempt while younger than D and deleted once it is older', () => {
        const young = fresh('age-target-young', 10, 5);
        writeFileSync(
          join(young.out, 'update.log'),
          `20200101T000000Z pre-update file=${young.files[0]} sha256=aa commit=abc to=def\n`,
        );
        let r = run(young.inst, young.out, '--max-age-days', '30');
        assert.equal(r.status, 0, r.stderr);
        assert.ok(existsSync(join(young.out, young.files[0])), 'young target stays');

        const old = fresh('age-target-old', 45, 5);
        writeFileSync(
          join(old.out, 'update.log'),
          `20200101T000000Z pre-update file=${old.files[0]} sha256=aa commit=abc to=def\n`,
        );
        r = run(old.inst, old.out, '--max-age-days', '30');
        assert.equal(r.status, 0, r.stderr);
        assert.equal(existsSync(join(old.out, old.files[0])), false, 'old target is expired');
        assert.equal(existsSync(join(old.out, `${old.files[0]}.sha256`)), false);
        assert.match(r.stdout, /rollback target but older than 30 days/);
        assert.ok(existsSync(join(old.out, old.files[1])));
      });

      test('an old backup is deleted even when --keep would leave fewer than N; --keep still applies to young ones', () => {
        const { inst, out, files } = fresh('age-and-keep', 60, 3, 2, 1);
        const r = run(inst, out, '--max-age-days', '30', '--keep', '2');
        assert.equal(r.status, 0, r.stderr);
        const left = archives(out);
        assert.equal(left.includes(files[0]), false, 'expired');
        assert.equal(left.includes(files[1]), false);
        assert.equal(left.includes(files[2]), false);
        assert.ok(left.includes(files[3]));
        assert.equal(left.length, 2);
      });

      test('the newest 2 backups are never expired by age, even when D is 1', () => {
        const { inst, out, files } = fresh('age-newest2', 40, 41, 42);
        const r = run(inst, out, '--max-age-days', '1');
        assert.equal(r.status, 0, r.stderr);
        assert.equal(archives(out).length, 2, 'the new backup and the one before it');
        assert.ok(existsSync(join(out, files[0])), 'the newest older backup stays');
        assert.match(r.stdout, /retention 1 days: 2 expired backup\(s\) deleted/);
      });

      test('a clock that runs 400 days fast leaves at least 2 backups (the new one and the one before it)', () => {
        const { inst, out, files } = fresh('age-fastclock', 5, 10, 20);
        const real = spawnSync('sh', ['-c', 'command -v date'], { encoding: 'utf8' }).stdout.trim();
        const bin = join(inst.dir, 'fastdate');
        mkdirSync(bin, { recursive: true });
        writeFileSync(
          join(bin, 'date'),
          `#!/bin/sh\ncase " $* " in *" -d "*) exec ${real} "$@" ;; esac\nexec ${real} -d '400 days' "$@"\n`,
        );
        chmodSync(join(bin, 'date'), 0o755);
        const r = sh(
          inst,
          'backup.sh',
          ['--out', out, '--recipient', pub, '--max-age-days', '30'],
          {
            env: { ...inst.env, PATH: `${bin}:${inst.env.PATH}` },
          },
        );
        assert.equal(r.status, 0, r.stderr);
        const left = archives(out);
        assert.equal(left.length, 2, left.join(' '));
        assert.ok(left.includes(files[0]), 'the backup before the new one stays');
        assert.equal(left.includes(files[1]) || left.includes(files[2]), false);
      });

      test('a backup dated up to a day ahead is kept with a warning; one dated further ahead is never expired and fails the run', () => {
        const slight = fresh('age-future-slight', 40, 41, -0.5);
        let r = run(slight.inst, slight.out, '--max-age-days', '30');
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stderr, /dated slightly in the future/);
        assert.ok(existsSync(join(slight.out, slight.files[2])));

        const far = fresh('age-future-far', 40, 41, -3);
        r = run(far.inst, far.out, '--max-age-days', '30');
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /dated more than a day in the future; it is NOT expired/);
        assert.ok(existsSync(join(far.out, far.files[2])), 'kept');
        assert.equal(
          existsSync(join(far.out, far.files[1])),
          false,
          'the real old ones still expire',
        );
      });

      test('a near-miss file name is warned about and never deleted', () => {
        const { inst, out, files } = fresh('age-nearmiss', 40, 41);
        const odd = `${files[0]}.bak`;
        writeFileSync(join(out, odd), 'secrets');
        const r = run(inst, out, '--max-age-days', '30');
        assert.equal(r.status, 0, r.stderr);
        assert.ok(existsSync(join(out, odd)));
        assert.match(
          r.stderr,
          new RegExp(`${odd.replace(/\./g, '\\.')} looks like a backup but is not named like one`),
        );
      });

      test('an unreadable update.log stops the retention too: nothing is deleted', () => {
        const { inst, out, files } = fresh('age-badlog', 40, 50);
        mkdirSync(join(out, 'update.log'));
        const r = run(inst, out, '--max-age-days', '30');
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /update\.log cannot be read; nothing was rotated/);
        for (const f of files) assert.ok(existsSync(join(out, f)), f);
      });

      test('a failed backup deletes nothing', () => {
        const { inst, out, files } = fresh('age-fail', 40);
        rmSync(join(inst.state, 'volumes/p_vault-data'), { recursive: true });
        assert.notEqual(run(inst, out, '--max-age-days', '30').status, 0);
        assert.ok(existsSync(join(out, files[0])));
      });

      test('--max-age-days needs a whole number of at least 1, checked before anything is touched', () => {
        const { inst, out, files } = fresh('age-arg', 40);
        for (const bad of ['0', '-3', 'x', '', '1.5', '1000000']) {
          const r = run(inst, out, '--max-age-days', bad);
          assert.notEqual(r.status, 0, bad);
          assert.match(r.stderr, /--max-age-days needs/, bad);
        }
        assert.notEqual(run(inst, out, '--max-age-days').status, 0);
        assert.deepEqual(archives(out), files);
      });

      test('without --max-age-days an old backup stays (no implicit retention)', () => {
        const { inst, out, files } = fresh('age-none', 400);
        assert.equal(run(inst, out).status, 0);
        assert.ok(existsSync(join(out, files[0])));
      });
    });

    test('leftover .partial files of earlier runs and old restore working copies are removed', () => {
      const { inst, out } = withOld('rot-left', 2);
      writeFileSync(join(out, `${OLD(1)}.partial`), 'half');
      writeFileSync(join(out, 'magnet-backup-29990101T000000Z.tar.age.partial'), 'a later stamp');
      mkdirSync(join(out, '.magnet-restore.OLD123'));
      mkdirSync(join(out, '.magnet-restore.NEW123'));
      const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
      utimesSync(join(out, '.magnet-restore.OLD123'), old, old);
      const r = run(inst, out, '--keep', '2');
      assert.equal(r.status, 0, r.stderr);
      const left = names(out);
      assert.equal(left.includes(`${OLD(1)}.partial`), false);
      assert.ok(
        left.includes('magnet-backup-29990101T000000Z.tar.age.partial'),
        'a later stamp is not ours',
      );
      assert.equal(left.includes('.magnet-restore.OLD123'), false);
      assert.ok(left.includes('.magnet-restore.NEW123'), 'a recent working copy may be in use');
    });
  });
});
