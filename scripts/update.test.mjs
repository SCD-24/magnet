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
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// deploy/update.sh (#1020, S7 items 1-8 and 13-16): update and rollback of a Compose install. Docker is
// replaced by deploy/backup/test/fake-docker.mjs; git, age, tar and install.sh are real, and the origin
// is a local git repository. The tests check the order and the refusals of the script, not Docker, Vault,
// Keycloak or a real migration.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const DOMAIN = 'magnet.example.com';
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
const SECRET_MARKER = 'CONFIG-ERROR-SECRET-MARKER-3c1d';
const GIT_ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const hasAge =
  spawnSync('age', ['--version']).status === 0 &&
  spawnSync('age-keygen', ['--version']).status === 0;
if (!hasAge)
  console.warn(
    'WARNING: age/age-keygen not installed, skipping scripts/update.test.mjs (apt install age)',
  );
const suite = hasAge ? describe : describe.skip;

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** The files of the repository an install needs, committed in a local "origin". */
function makeOrigin(base) {
  const src = join(base, 'origin');
  mkdirSync(src, { recursive: true });
  git(src, 'init', '-q', '-b', 'main');
  for (const rel of [
    'deploy/install.sh',
    'deploy/env-gen.sh',
    'deploy/update.sh',
    'deploy/backup',
    'infra/keycloak/magnet-realm.json',
  ]) {
    mkdirSync(dirname(join(src, rel)), { recursive: true });
    cpSync(join(repoRoot, rel), join(src, rel), { recursive: true });
  }
  mkdirSync(join(src, 'deploy/compose'), { recursive: true });
  writeFileSync(join(src, 'deploy/compose/production.env'), 'MAGNET_NODE_ENV=production\n');
  writeFileSync(join(src, 'docker-compose.yml'), 'services: {}\n');
  // backup.sh writes the newest migration name into the backup (files/VERSION) and refuses without one
  mkdirSync(join(src, 'db/migrations'), { recursive: true });
  writeFileSync(join(src, 'db/migrations/0001_init.sql'), '-- test\n');
  mkdirSync(join(src, 'infra/vault'), { recursive: true });
  writeFileSync(join(src, 'infra/vault/config.hcl'), '# v1\n');
  writeFileSync(join(src, 'infra/vault/entrypoint.sh'), '# v1\n');
  writeFileSync(join(src, '.gitignore'), '.env\n.env.*\ndeploy/rendered/\n.agent-vm-image/\n');
  git(src, 'add', '-A');
  git(src, 'commit', '-q', '-m', 'v1');
  return src;
}

/** A second release on origin: one more file, and the Vault config too when vault is true. */
function release(src, tag, { vault = false } = {}) {
  writeFileSync(join(src, `release-${tag}.txt`), `${tag}\n`);
  if (vault) writeFileSync(join(src, 'infra/vault/config.hcl'), `# ${tag}\n`);
  git(src, 'add', '-A');
  git(src, 'commit', '-q', '-m', tag);
  git(src, 'tag', tag);
  return git(src, 'rev-parse', 'HEAD');
}

suite('deploy/update.sh', () => {
  let base;
  let pub;
  let identity;
  let n = 0;

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-update-test-'));
    identity = join(base, 'key.txt');
    assert.equal(spawnSync('age-keygen', ['-o', identity]).status, 0);
    pub = spawnSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).stdout.trim();
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  /** A fake install: a clone of a fresh origin at v1, .env from install.sh, volumes, a fake docker. */
  function makeInstall() {
    const dir = join(base, `i${n++}`);
    mkdirSync(dir, { recursive: true });
    const origin = makeOrigin(dir);
    const repo = join(dir, 'p');
    git(dir, 'clone', '-q', origin, repo);
    const state = join(dir, 'state');
    const bin = join(dir, 'bin');
    const tls = join(dir, 'tls');
    const out = join(dir, 'out');
    for (const d of [state, bin, tls]) mkdirSync(d, { recursive: true });
    writeFileSync(
      join(bin, 'docker'),
      // node would read a `--env-file` after the script name as its own option: drop Compose's global flags here.
      `#!/bin/sh\nif [ "$1" = compose ]; then echo "COMPOSE_FILE=$COMPOSE_FILE $*" >> "$FAKE_DOCKER_STATE/flags.log"; shift; while [ "$1" = --env-file ] || [ "$1" = -f ]; do shift 2; done; set -- compose "$@"; fi\nexec node "${join(repoRoot, 'deploy/backup/test/fake-docker.mjs')}" "$@"\n`,
    );
    chmodSync(join(bin, 'docker'), 0o755);
    const env = {
      ...process.env,
      ...GIT_ENV,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_DOCKER_STATE: state,
      FAKE_DOCKER_RUNNING: '1',
      COMPOSE_PROJECT_NAME: 'p',
      MAGNET_TLS_DIR: tls,
      MAGNET_IMAGE_TAG: 'v1.0.0',
      MAGNET_UPDATE_POLL_S: '1',
      MAGNET_UPDATE_WAIT_S: '2',
    };
    delete env.MAGNET_BACKUP_RECIPIENT;
    const inst = { dir, origin, repo, state, tls, out, env };
    const r = spawnSync(
      'bash',
      [join(repo, 'deploy/install.sh'), '--domain', DOMAIN, '--render-only'],
      {
        encoding: 'utf8',
        env,
      },
    );
    assert.equal(r.status, 0, r.stderr);
    for (const v of VOLUMES) mkdirSync(join(state, 'volumes', `p_${v}`), { recursive: true });
    writeFileSync(join(state, 'volumes/p_vault-init-data/unseal-key'), UNSEAL);
    writeFileSync(join(state, 'volumes/p_postgres18-data/PG_VERSION'), 'v1 data\n');
    mkdirSync(join(tls, 'ca'), { recursive: true });
    writeFileSync(join(tls, 'ca/ca.key'), 'CA-KEY');
    inst.v1 = git(repo, 'rev-parse', 'HEAD');
    return inst;
  }

  const upd = (inst, args, extraEnv = {}) =>
    spawnSync('bash', [join(inst.repo, 'deploy/update.sh'), ...args], {
      env: { ...inst.env, ...extraEnv },
      encoding: 'utf8',
      input: '',
    });
  // The keys of this suite are classical age keys, and the flag is always given: these tests check what update.sh does,
  // not which keys backup.sh accepts, so they behave the same on every age version. It also proves update.sh passes
  // the flag on to backup.sh. The post-quantum default of backup.sh is tested in scripts/backup.test.mjs.
  const base_args = (inst, ref) => [
    '--ref',
    ref,
    '--out',
    inst.out,
    '--recipient',
    pub,
    '--allow-legacy-recipient',
  ];
  const calls = (inst) =>
    existsSync(join(inst.state, 'calls.log'))
      ? readFileSync(join(inst.state, 'calls.log'), 'utf8').split('\n').filter(Boolean)
      : [];
  /** Every `docker compose` call with its global flags (the fake drops them from calls.log) and COMPOSE_FILE. */
  const flags = (inst) =>
    existsSync(join(inst.state, 'flags.log'))
      ? readFileSync(join(inst.state, 'flags.log'), 'utf8').split('\n').filter(Boolean)
      : [];
  const head = (inst) => git(inst.repo, 'rev-parse', 'HEAD');
  const envHash = (inst) => sha256(join(inst.repo, '.env'));
  const backups = (inst) =>
    existsSync(inst.out) ? readdirSync(inst.out).filter((f) => f.endsWith('.tar.age')) : [];
  const idx = (list, re) => list.findIndex((c) => re.test(c));
  const pgFile = (inst) => join(inst.state, 'volumes/p_postgres18-data/PG_VERSION');

  /** The rules of S7 item 3 and 4 and the secret rules of item 6, over every call a run made. */
  function assertSafeCalls(inst) {
    for (const c of calls(inst)) {
      assert.doesNotMatch(c, /\bdown\b/, c);
      assert.doesNotMatch(c, /\bvolume (rm|prune)\b/, c);
      assert.doesNotMatch(c, /--renew-anon-volumes| -V\b/, c);
      assert.doesNotMatch(c, /generate-root|operator unseal|sys\/unseal/, c);
      assert.doesNotMatch(c, /\b(logs|exec)\b/, c);
      if (/^compose .*\bup\b/.test(c)) {
        // The fake drops the global flags; the real flags are checked in the script text below.
        assert.doesNotMatch(c, /--force-recreate (?!vault$)/, c);
      }
    }
  }

  test('updates: backup first, then pull and up at the new commit, .env untouched', () => {
    const inst = makeInstall();
    const v2 = release(inst.origin, 'v2.0.0');
    const before = envHash(inst);
    const r = upd(inst, base_args(inst, 'v2.0.0'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(head(inst), v2);
    assert.equal(envHash(inst), before, '.env is never rewritten');
    assert.equal(backups(inst).length, 1);
    const log = readFileSync(join(inst.out, 'update.log'), 'utf8');
    const file = backups(inst)[0];
    assert.match(
      log,
      new RegExp(
        `pre-update file=${file} sha256=${sha256(join(inst.out, file))} commit=${inst.v1}`,
      ),
    );
    assert.match(log, /result ok/);
    assert.equal(statSync(join(inst.out, 'update.log')).mode & 0o777, 0o600);
    assert.equal(statSync(inst.out).mode & 0o777, 0o700);
    assert.match(r.stdout, /pre-update backup sha256: [0-9a-f]{64}/);
    const c = calls(inst);
    const backupRun = idx(c, /^run /);
    const pull = idx(c, /^compose pull/);
    const up = idx(c, /^compose up/);
    assert.ok(backupRun >= 0 && pull > backupRun && up > pull, c.join('\n'));
    assert.match(c[up], /up -d --build$/);
    assert.ok(
      !c.some((x) => /force-recreate/.test(x)),
      'vault is not recreated when its files did not change',
    );
    assert.equal(
      readFileSync(join(inst.state, 'up-heads.log'), 'utf8').trim(),
      v2,
      'up ran on the new checkout',
    );
    assertSafeCalls(inst);
    assert.doesNotMatch(r.stdout + r.stderr, /UNSEAL-KEY|TEMPORAL_PAYLOAD_KEY=/);
    assert.doesNotMatch(log, /TEMPORAL_PAYLOAD_KEY|PASSWORD|UNSEAL/);
  });

  test('stops with nothing changed when the backup fails', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    rmSync(join(inst.state, 'volumes/p_vault-data'), { recursive: true });
    const r = upd(inst, base_args(inst, 'v2.0.0'));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /the backup failed: the update is stopped and nothing was changed/);
    assert.equal(head(inst), inst.v1);
    assert.equal(backups(inst).length, 0);
    assert.ok(!calls(inst).some((c) => /^compose (pull|up)/.test(c)));
    assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /backup-failed/);
  });

  test('a classical recipient without --allow-legacy-recipient stops at the backup and changes nothing', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, ['--ref', 'v2.0.0', '--out', inst.out, '--recipient', pub]);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    // The refusal comes from backup.sh: its recipient check, or on an age older than 1.3.0 its version check. Both
    // name --allow-legacy-recipient and both come before anything is touched.
    assert.match(r.stderr, /--allow-legacy-recipient/);
    assert.match(r.stderr, /the backup failed: the update is stopped and nothing was changed/);
    assert.equal(head(inst), inst.v1);
    assert.equal(backups(inst).length, 0);
    assert.equal(calls(inst).length, 0, 'no docker call: the stack is untouched');
    assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /backup-failed/);
  });

  test('--allow-legacy-recipient reaches backup.sh: the update goes on and backup.sh printed its warning', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /backup: WARNING: --allow-legacy-recipient/);
    assert.equal(backups(inst).length, 1);
  });

  test('refuses an update without a recipient, a ref, an out directory, or with rollback options', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    for (const args of [
      ['--ref', 'v2.0.0', '--out', inst.out],
      ['--out', inst.out, '--recipient', pub, '--allow-legacy-recipient'],
      ['--ref', 'v2.0.0', '--recipient', pub, '--allow-legacy-recipient'],
      [...base_args(inst, 'v2.0.0'), '--identity', identity],
      [...base_args(inst, 'v2.0.0'), '--skip-backup'],
    ]) {
      const r = upd(inst, args);
      assert.notEqual(r.status, 0, args.join(' '));
    }
    assert.equal(head(inst), inst.v1);
    assert.equal(calls(inst).length, 0);
  });

  test('refuses a private key as the backup recipient', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const secret = /AGE-SECRET-KEY-\S+/.exec(readFileSync(identity, 'utf8'))[0];
    const r = upd(inst, [
      '--ref',
      'v2.0.0',
      '--out',
      inst.out,
      '--recipient',
      secret,
      '--allow-legacy-recipient',
    ]);
    assert.notEqual(r.status, 0);
    assert.equal(head(inst), inst.v1);
    assert.ok(!calls(inst).some((c) => /^compose (pull|up)/.test(c)));
  });

  describe('--keep N (backup rotation after the pre-update backup, #1020)', () => {
    const OLD = (n) => `magnet-backup-2020010${n}T000000Z.tar.age`;
    function withOldBackups(inst, log = '') {
      mkdirSync(inst.out, { recursive: true, mode: 0o700 });
      for (const n of [1, 2, 3, 4]) {
        writeFileSync(join(inst.out, OLD(n)), `old ${n}`);
        writeFileSync(join(inst.out, `${OLD(n)}.sha256`), `sum  ${OLD(n)}\n`);
      }
      if (log) writeFileSync(join(inst.out, 'update.log'), log, { mode: 0o600 });
    }

    test('rotates old backups after the backup, keeps the newest N and the rollback target, then updates', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      withOldBackups(
        inst,
        `20200101T010000Z pre-update file=${OLD(1)} sha256=${'0'.repeat(64)} commit=x to=y\n`,
      );
      const r = upd(inst, [...base_args(inst, 'v2.0.0'), '--keep', '2']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const left = readdirSync(inst.out).filter((f) => f.endsWith('.tar.age'));
      const fresh = left.filter((f) => !f.startsWith('magnet-backup-2020'));
      assert.equal(fresh.length, 1, 'the new pre-update backup is kept');
      assert.deepEqual(
        left.filter((f) => f.startsWith('magnet-backup-2020')).sort(),
        [OLD(1), OLD(4)],
        'newest old one and the old rollback target stay; the rest is rotated out',
      );
      assert.ok(!existsSync(join(inst.out, `${OLD(2)}.sha256`)));
      assert.match(r.stdout, /rotated out/);
      assert.notEqual(head(inst), inst.v1, 'the update ran');
      // the record of this update points at the new backup, so a rollback still has its target
      const log = readFileSync(join(inst.out, 'update.log'), 'utf8');
      assert.match(log, new RegExp(`pre-update file=${fresh[0]} `));
    });

    test('--max-age-days is passed to backup.sh: an old backup and an old rollback target expire, a young one stays', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      mkdirSync(inst.out, { recursive: true, mode: 0o700 });
      const stamp = (days) =>
        new Date(Date.now() - days * 86400e3)
          .toISOString()
          .replace(/[-:]/g, '')
          .replace(/\.\d{3}/, '');
      const [oldTarget, old, young] = [45, 40, 3].map((d) => `magnet-backup-${stamp(d)}.tar.age`);
      for (const f of [oldTarget, old, young]) {
        writeFileSync(join(inst.out, f), 'x');
        writeFileSync(join(inst.out, `${f}.sha256`), `sum  ${f}\n`);
      }
      writeFileSync(
        join(inst.out, 'update.log'),
        `20200101T010000Z pre-update file=${oldTarget} sha256=${'0'.repeat(64)} commit=x to=y\n`,
        { mode: 0o600 },
      );
      const r = upd(inst, [...base_args(inst, 'v2.0.0'), '--max-age-days', '30']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const left = readdirSync(inst.out).filter((f) => f.endsWith('.tar.age'));
      assert.ok(!left.includes(oldTarget) && !left.includes(old), `expired: ${left}`);
      assert.ok(left.includes(young));
      assert.equal(left.length, 2, 'the young one and the new pre-update backup');
      assert.notEqual(head(inst), inst.v1, 'the update ran');
    });

    test('refuses a bad --max-age-days before anything runs; rollback refuses it too', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      for (const bad of [
        ['--max-age-days'],
        ['--max-age-days', '0'],
        ['--max-age-days', 'x'],
        ['--max-age-days', '-1'],
      ]) {
        const r = upd(inst, [...base_args(inst, 'v2.0.0'), ...bad]);
        assert.notEqual(r.status, 0, bad.join(' '));
        assert.match(r.stderr, /--max-age-days needs/, bad.join(' '));
      }
      const rb = upd(inst, [
        '--rollback',
        '--out',
        inst.out,
        '--identity',
        identity,
        '--yes',
        '--max-age-days',
        '30',
      ]);
      assert.notEqual(rb.status, 0);
      assert.match(rb.stderr, /--max-age-days is for an update/);
      assert.equal(head(inst), inst.v1);
      assert.equal(calls(inst).length, 0);
      assert.equal(backups(inst).length, 0);
    });

    test('an update without --keep deletes no backup', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      withOldBackups(inst);
      const r = upd(inst, base_args(inst, 'v2.0.0'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(backups(inst).length, 5);
    });

    test('refuses a --keep that is missing, below 2 or not a number before anything runs; rollback refuses it too', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      for (const bad of [
        ['--keep'],
        ['--keep', '1'],
        ['--keep', '0'],
        ['--keep', 'x'],
        ['--keep', '-3'],
        ['--keep', '2.5'],
      ]) {
        const r = upd(inst, [...base_args(inst, 'v2.0.0'), ...bad]);
        assert.notEqual(r.status, 0, bad.join(' '));
        assert.match(r.stderr, /--keep needs/, bad.join(' '));
      }
      const rb = upd(inst, [
        '--rollback',
        '--out',
        inst.out,
        '--identity',
        identity,
        '--yes',
        '--keep',
        '2',
      ]);
      assert.notEqual(rb.status, 0);
      assert.match(rb.stderr, /--keep is for an update/);
      assert.equal(head(inst), inst.v1);
      assert.equal(calls(inst).length, 0);
      assert.equal(backups(inst).length, 0);
    });

    test('rollback refuses --allow-legacy-recipient before anything runs', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      const rb = upd(inst, [
        '--rollback',
        '--out',
        inst.out,
        '--identity',
        identity,
        '--yes',
        '--allow-legacy-recipient',
      ]);
      assert.notEqual(rb.status, 0);
      assert.match(rb.stderr, /--allow-legacy-recipient is for an update/);
      assert.equal(head(inst), inst.v1);
      assert.equal(calls(inst).length, 0);
      assert.equal(backups(inst).length, 0);
    });

    test('--keep alone is not a recipient: the early "give --recipient" check still stops the run, nothing is called', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      const r = upd(inst, ['--ref', 'v2.0.0', '--out', inst.out, '--keep', '2'], {
        MAGNET_BACKUP_RECIPIENT: '',
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /give --recipient/);
      assert.equal(head(inst), inst.v1);
      assert.equal(calls(inst).length, 0);
      assert.equal(backups(inst).length, 0);
    });

    test('--light: every Compose call of the update names light.yml, and the backup is a --light backup (#1020, #1017)', () => {
      const inst = makeInstall();
      const v2 = release(inst.origin, 'v2.0.0');
      // A light install has none of the volumes that light.yml removes.
      for (const v of ['minio-data', 'computer-runtime-state', 'computer-runtime-cold-tier'])
        rmSync(join(inst.state, 'volumes', `p_${v}`), { recursive: true });
      // Without --light the same host is a full stack with missing volumes: the backup refuses, nothing changes.
      let r = upd(inst, base_args(inst, 'v2.0.0'));
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /backup failed/);
      assert.equal(head(inst), inst.v1);
      assert.ok(!flags(inst).some((c) => /light\.yml/.test(c)));

      r = upd(inst, [...base_args(inst, 'v2.0.0'), '--light']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(head(inst), v2);
      assert.match(r.stdout, /--light: no volume p_minio-data, skipped/);
      const compose = flags(inst).filter((c) => / compose /.test(c));
      // pull and up are update.sh's own calls and carry the -f flags; ps, stop and start come from backup.sh,
      // which reads COMPOSE_FILE.
      const own = compose.filter((c) => / compose (--env-file \S+ )*-f .*\b(pull|up)\b/.test(c));
      assert.equal(own.length, 2, compose.join('\n'));
      for (const c of own)
        assert.match(
          c,
          /-f docker-compose\.yml -f deploy\/compose\/proxy\.yml -f deploy\/compose\/light\.yml /,
          c,
        );
      const viaEnv = compose.filter((c) => / compose (ps|stop|start)\b/.test(c));
      assert.ok(viaEnv.length >= 2, compose.join('\n'));
      for (const c of viaEnv)
        assert.match(c, /^COMPOSE_FILE=\S*docker-compose\.yml:\S*proxy\.yml:\S*light\.yml /, c);
      assert.ok(
        compose.some((c) => / compose stop\b/.test(c)),
        'the backup stopped the stack',
      );
    });

    test('a rotation that cannot finish stops the update before it changes anything, and deletes nothing', () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      // a pre-update record that names no backup file: the rollback target is unknown, so nothing is rotated
      withOldBackups(inst, '20200101T010000Z pre-update file=not-a-backup commit=x to=y\n');
      const r = upd(inst, [...base_args(inst, 'v2.0.0'), '--keep', '2']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /the backup failed: the update is stopped and nothing was changed/);
      assert.equal(head(inst), inst.v1);
      assert.ok(!calls(inst).some((c) => /^compose (pull|up)/.test(c)));
      for (const n of [1, 2, 3, 4])
        assert.ok(existsSync(join(inst.out, OLD(n))), `${OLD(n)} still there`);
    });
  });

  test('refuses a dirty tree, nothing changed', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    writeFileSync(join(inst.repo, 'infra/vault/entrypoint.sh'), '# local edit\n');
    const r = upd(inst, base_args(inst, 'v2.0.0'));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /git tree is not clean/);
    assert.equal(head(inst), inst.v1);
    assert.equal(backups(inst).length, 0);
    assert.equal(calls(inst).length, 0);
  });

  test('refuses a ref that is not a fast-forward, or not a ref', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    // A local commit that origin does not have: HEAD has diverged from v2.0.0.
    writeFileSync(join(inst.repo, 'local.txt'), 'x\n');
    git(inst.repo, 'add', 'local.txt');
    git(inst.repo, 'commit', '-q', '-m', 'local');
    const diverged = head(inst);
    let r = upd(inst, base_args(inst, 'v2.0.0'));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not a fast-forward/);
    r = upd(inst, base_args(inst, 'no-such-tag'));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not a tag or a commit/);
    r = upd(inst, base_args(inst, 'main; rm -rf x'));
    assert.notEqual(r.status, 0);
    assert.equal(head(inst), diverged);
    assert.equal(backups(inst).length, 0);
    assert.ok(!calls(inst).some((c) => /^compose (pull|up)/.test(c)));
  });

  test('refuses an unpinned image tag unless --build-from-checkout', () => {
    for (const tag of ['', 'dev', 'latest', 'LATEST']) {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      const r = upd(inst, base_args(inst, 'v2.0.0'), { MAGNET_IMAGE_TAG: tag });
      assert.notEqual(r.status, 0, tag);
      assert.match(r.stderr, /not a pinned release/);
      assert.equal(head(inst), inst.v1);
      assert.equal(backups(inst).length, 0);
    }
    const inst = makeInstall();
    const v2 = release(inst.origin, 'v2.0.0');
    const r = upd(inst, [...base_args(inst, 'v2.0.0'), '--build-from-checkout'], {
      MAGNET_IMAGE_TAG: '',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(head(inst), v2);
    assert.match(r.stdout, /built from this checkout.*not signed/);
  });

  test('prints the "built from this checkout, not signed" notice for a pinned tag too', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), { MAGNET_IMAGE_TAG: 'v1.0.0' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /images: built from this checkout.*not signed/);
  });

  test('recreates vault first and waits for it when its config changed', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0', { vault: true });
    const r = upd(inst, base_args(inst, 'v2.0.0'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const c = calls(inst);
    const recreate = idx(c, /^compose up -d --force-recreate vault$/);
    const full = idx(c, /^compose up -d --build$/);
    assert.ok(recreate >= 0 && full > recreate, c.join('\n'));
    assert.ok(
      idx(c, /^inspect .*Health\.Status/) > recreate && idx(c, /^inspect .*Health\.Status/) < full,
    );
    assertSafeCalls(inst);
  });

  test('a vault that does not become healthy fails the update before the full up', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0', { vault: true });
    const r = upd(inst, base_args(inst, 'v2.0.0'), { FAKE_DOCKER_VAULT_HEALTH: 'unhealthy' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /vault is not healthy/);
    assert.match(r.stderr, /--rollback/);
    assert.ok(!calls(inst).some((c) => /^compose up -d --build$/.test(c)));
  });

  for (const [name, env, pattern] of [
    ['migrate', { FAKE_DOCKER_EXIT_MIGRATE: '1' }, /database migration did not complete/],
    ['vault-init', { FAKE_DOCKER_EXIT_VAULT_INIT: '2' }, /vault-init did not complete/],
    ['pull', { FAKE_DOCKER_PULL_RC: '1' }, /pull failed/],
    ['up', { FAKE_DOCKER_UP_RC: '1' }, /docker compose up failed/],
  ]) {
    test(`fails and offers the rollback when ${name} fails`, () => {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      const r = upd(inst, base_args(inst, 'v2.0.0'), env);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, pattern);
      assert.match(r.stderr, /FAILED/);
      assert.match(r.stderr, /deploy\/update\.sh --rollback --out/);
      assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /result failed/);
      assert.equal(backups(inst).length, 1);
      if (name === 'pull') assert.ok(!calls(inst).some((c) => /^compose up/.test(c)));
      assertSafeCalls(inst);
    });
  }

  test('reports a held-back proxy (signup-guard exit 5) as exit 5, not as a failure, and does not retry', () => {
    const inst = makeInstall();
    const v2 = release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), { FAKE_DOCKER_EXIT_SIGNUP_GUARD: '5' });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /PROXY HELD BACK/);
    assert.equal(head(inst), v2);
    assert.equal(calls(inst).filter((c) => /^compose up/.test(c)).length, 1, 'up ran once');
    assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /result proxy-held-back/);
  });

  test('reports a held-back proxy (erasure-guard exit 6) as exit 5, not as a failure (#179)', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), { FAKE_DOCKER_EXIT_ERASURE_GUARD: '6' });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /PROXY HELD BACK: completed account erasures/);
    assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /erasure-guard=6/);
    assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /result proxy-held-back/);
  });

  test('erasure-guard exit 6 with a failed up and a service not running is a failure, not exit 5 (#179)', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), {
      FAKE_DOCKER_EXIT_ERASURE_GUARD: '6',
      FAKE_DOCKER_UP_RC: '1',
      FAKE_DOCKER_DOWN: 'platform-api',
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /PROXY HELD BACK/);
    assert.match(r.stderr, /erasure-guard exited 6/);
  });

  test('a stale erasure-guard container is a failed start, not a pass (#179)', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), {
      FAKE_DOCKER_UP_RC: '1',
      FAKE_DOCKER_STALE: 'erasure-guard',
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /erasure-guard did not pass \(exit stale/);
  });

  test('signup-guard exit 5 with a failed up is a held-back proxy only while the other services run', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), {
      FAKE_DOCKER_EXIT_SIGNUP_GUARD: '5',
      FAKE_DOCKER_UP_RC: '1',
    });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /PROXY HELD BACK/);
  });

  test('signup-guard exit 5 with a failed up and a service not running is a failure, not exit 5', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), {
      FAKE_DOCKER_EXIT_SIGNUP_GUARD: '5',
      FAKE_DOCKER_UP_RC: '1',
      FAKE_DOCKER_DOWN: 'platform-api',
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /PROXY HELD BACK/);
    assert.match(r.stderr, /failed start, not only a held-back proxy/);
    assert.match(r.stderr, /FAILED/);
    assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /result failed/);
  });

  test('ignores the exit code of a one-shot container left over from an earlier run when up failed', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    // The build failed: `up` started nothing, and the old signup-guard container still says "exited 5".
    const r = upd(inst, base_args(inst, 'v2.0.0'), {
      FAKE_DOCKER_EXIT_SIGNUP_GUARD: '5',
      FAKE_DOCKER_UP_RC: '1',
      FAKE_DOCKER_STALE: 'signup-guard',
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /PROXY HELD BACK/);
    assert.match(r.stderr, /signup-guard did not pass \(exit stale/);
    assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /signup-guard=stale/);
  });

  test('a stale migrate container does not pass for a finished migration when up failed', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), {
      FAKE_DOCKER_UP_RC: '1',
      FAKE_DOCKER_STALE: 'migrate vault-init signup-guard',
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /migration did not complete \(migrate: stale\)/);
  });

  test('puts the checkout back and prints no secret when compose cannot read its config', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const r = upd(inst, base_args(inst, 'v2.0.0'), { FAKE_DOCKER_CONFIG_RC: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /NEW_THING/);
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET_MARKER));
    assert.equal(head(inst), inst.v1);
    assert.ok(!calls(inst).some((c) => /^compose (pull|up)/.test(c)));
    assert.equal(backups(inst).length, 1, 'the backup was made, and is kept');
  });

  test('never overwrites a .env value and never runs install.sh with --domain', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    const envBefore = readFileSync(join(inst.repo, '.env'), 'utf8');
    const r = upd(inst, base_args(inst, 'v2.0.0'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(join(inst.repo, '.env'), 'utf8'), envBefore);
    assert.deepEqual(
      readdirSync(inst.repo).filter((f) => f.startsWith('.env.')),
      [],
    );
  });

  test('refuses while another update holds the lock', () => {
    const inst = makeInstall();
    release(inst.origin, 'v2.0.0');
    mkdirSync(inst.out, { recursive: true });
    const r = spawnSync(
      'bash',
      [
        '-c',
        `flock "${inst.out}/.update.lock" bash "${join(inst.repo, 'deploy/update.sh')}" ${base_args(
          inst,
          'v2.0.0',
        )
          .map((a) => `'${a}'`)
          .join(' ')}`,
      ],
      { env: inst.env, encoding: 'utf8' },
    );
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /another update or rollback is running/);
    assert.equal(head(inst), inst.v1);
  });

  describe('--rollback', () => {
    function updated() {
      const inst = makeInstall();
      release(inst.origin, 'v2.0.0');
      const r = upd(inst, base_args(inst, 'v2.0.0'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      writeFileSync(pgFile(inst), 'v2 data, written after the update\n');
      writeFileSync(join(inst.state, 'volumes/p_postgres18-data/after-update'), 'new row\n');
      return inst;
    }
    const rb = (inst, extra, env = {}) =>
      upd(inst, ['--rollback', '--out', inst.out, '--identity', identity, ...extra], env);

    test('restores the pre-update backup at the pre-update commit, then starts the stack', () => {
      const inst = updated();
      const envBefore = readFileSync(join(inst.repo, '.env'), 'utf8');
      const callsBefore = calls(inst).length;
      const r = rb(inst, ['--yes']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(head(inst), inst.v1, 'checked out the commit recorded before the update');
      assert.equal(readFileSync(pgFile(inst), 'utf8'), 'v1 data\n');
      assert.ok(!existsSync(join(inst.state, 'volumes/p_postgres18-data/after-update')));
      assert.equal(readFileSync(join(inst.repo, '.env'), 'utf8'), envBefore);
      assert.ok(existsSync(identity), 'the identity file is not deleted');
      assert.match(r.stdout, /Take the age private key .* off this server/);
      assert.match(r.stderr, /LOSES EVERYTHING WRITTEN AFTER THE UPDATE/);
      assert.match(r.stdout, /protects against corruption only|sha256 recorded in update\.log/);
      const c = calls(inst).slice(callsBefore);
      const stop = idx(c, /^compose stop/);
      const restoreRun = c.findIndex((x, i) => i > stop && /^run /.test(x));
      const up = idx(c, /^compose up/);
      assert.ok(stop >= 0 && restoreRun > stop && up > restoreRun, c.join('\n'));
      const heads = readFileSync(join(inst.state, 'up-heads.log'), 'utf8').trim().split('\n');
      assert.equal(heads.at(-1), inst.v1, 'the stack was started on the old checkout');
      assert.match(readFileSync(join(inst.out, 'update.log'), 'utf8'), /rollback done/);
      assert.ok(existsSync(join(inst.repo, 'deploy/rendered/realm/magnet-realm.json')));
      assertSafeCalls(inst);
    });

    test('needs the identity every time, and never stores it', () => {
      const inst = updated();
      let r = upd(inst, ['--rollback', '--out', inst.out, '--yes']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /--identity FILE/);
      r = rb(inst, ['--yes']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(
        readFileSync(join(inst.out, 'update.log'), 'utf8').includes('AGE-SECRET-KEY'),
        false,
      );
      assert.equal(
        readdirSync(inst.out).some((f) =>
          readFileSync(join(inst.out, f)).includes('AGE-SECRET-KEY'),
        ),
        false,
      );
      assert.equal(
        r.stdout.includes('AGE-SECRET-KEY') || r.stderr.includes('AGE-SECRET-KEY'),
        false,
      );
    });

    test('asks for confirmation: no terminal and no --yes refuses, nothing is stopped', () => {
      const inst = updated();
      const callsBefore = calls(inst).length;
      const r = rb(inst, []);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /give --yes to confirm/);
      assert.equal(head(inst), git(inst.repo, 'rev-parse', 'HEAD'));
      assert.notEqual(head(inst), inst.v1);
      assert.equal(readFileSync(pgFile(inst), 'utf8'), 'v2 data, written after the update\n');
      assert.equal(calls(inst).length, callsBefore);
    });

    test('a wrong operator sha256 or a wrong identity refuses before anything is stopped', () => {
      const inst = updated();
      const callsBefore = calls(inst).length;
      let r = rb(inst, ['--yes', '--sha256', 'ab'.repeat(32)]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /sha256 of .* is not /);
      r = rb(inst, ['--yes', '--sha256', 'xyz']);
      assert.notEqual(r.status, 0);
      const other = join(inst.dir, 'other-key.txt');
      assert.equal(spawnSync('age-keygen', ['-o', other]).status, 0);
      r = upd(inst, ['--rollback', '--out', inst.out, '--identity', other, '--yes']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /cannot decrypt/);
      assert.notEqual(head(inst), inst.v1);
      assert.equal(calls(inst).length, callsBefore, 'no docker call: the stack is still running');
    });

    test('prefers the operator sha256 over the one in update.log', () => {
      const inst = updated();
      const file = backups(inst)[0];
      const r = rb(inst, ['--yes', '--sha256', sha256(join(inst.out, file)).toUpperCase()]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /checked against the sha256 you gave/);
    });

    test('a corrupted backup is refused by the recorded sha256', () => {
      const inst = updated();
      const file = join(inst.out, backups(inst)[0]);
      writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from('x')]));
      const r = rb(inst, ['--yes']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /sha256 of .* is not /);
      assert.notEqual(head(inst), inst.v1);
    });

    test('refuses without an update.log record, and a record that was edited into something odd', () => {
      const inst = makeInstall();
      mkdirSync(inst.out, { recursive: true });
      let r = rb(inst, ['--yes']);
      assert.notEqual(r.status, 0);
      writeFileSync(
        join(inst.out, 'update.log'),
        `20260101T000000Z pre-update file=../../etc/passwd sha256=${'a'.repeat(64)} commit=${inst.v1} to=x\n`,
      );
      r = rb(inst, ['--yes']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /not a magnet backup name/);
      assert.equal(calls(inst).length, 0);
    });

    test('rollback and --ref cannot be combined', () => {
      const inst = updated();
      const r = rb(inst, ['--yes', '--ref', 'v2.0.0']);
      assert.notEqual(r.status, 0);
    });
  });

  test('the script text keeps the rules of the design check', () => {
    const text = readFileSync(join(repoRoot, 'deploy/update.sh'), 'utf8');
    const code = text
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');
    assert.doesNotMatch(code, /set -x|set -o xtrace/);
    assert.doesNotMatch(
      code,
      /down -v|volume rm|volume prune|renew-anon-volumes|generate-root|operator unseal|sys\/unseal/,
    );
    assert.doesNotMatch(code, /render_env|install\.sh"? --domain|unseal-key/);
    assert.doesNotMatch(code, /compose "?(logs|exec)|compose config(?! --quiet)/);
    assert.match(code, /--env-file \.env --env-file deploy\/compose\/production\.env/);
    assert.match(code, /-f docker-compose\.yml -f deploy\/compose\/proxy\.yml/);
    assert.match(code, /\.env/);
    assert.doesNotMatch(code, /(>|>>) *"?\$ROOT\/\.env/);
    assert.equal(statSync(join(repoRoot, 'deploy/update.sh')).mode & 0o100, 0o100, 'executable');
  });
});
