import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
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
const DOMAIN = 'magnet.example.com';
const PROJECT_VOLUMES = [
  'postgres18-data',
  'minio-data',
  'vault-data',
  'vault-init-data',
  'spire-server-data',
  'spire-agent-data',
  'computer-runtime-state',
  'computer-runtime-cold-tier',
  'proxy-data',
  'proxy-config',
  'spire-agent-admin',
  'spire-server-socket',
];
const OTHERS = ['other_vault-data', 'p_vault-data-old', 'xp_vault-data', 'p_extra', 'p'];

const hasAge =
  spawnSync('age', ['--version']).status === 0 &&
  spawnSync('age-keygen', ['--version']).status === 0;
const hasPython = spawnSync('python3', ['--version']).status === 0;
if (!hasAge)
  console.warn('WARNING: age not installed, skipping scripts/uninstall.test.mjs (apt install age)');
const suite = hasAge ? describe : describe.skip;

const PTY = `
import os, pty, sys, select
answers = sys.argv[1].split('|')
argv = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
out = b''
seen = 0
while True:
    r, _, _ = select.select([fd], [], [], 30)
    if not r: break
    try: d = os.read(fd, 4096)
    except OSError: break
    if not d: break
    out += d
    while seen < len(answers) and out.count(b'type ') > seen:
        os.write(fd, (answers[seen] + '\\n').encode()); seen += 1
_, st = os.waitpid(pid, 0)
sys.stdout.write(out.decode(errors='replace'))
sys.exit(os.waitstatus_to_exitcode(st))
`;

suite('deploy/uninstall.sh', () => {
  let base;
  let pub;
  let identity;
  let n = 0;

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-uninstall-test-'));
    identity = join(base, 'key.txt');
    assert.equal(spawnSync('age-keygen', ['-o', identity]).status, 0);
    pub = spawnSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).stdout.trim();
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  function makeInstall() {
    const dir = join(base, `i${n++}`);
    const repo = join(dir, 'p');
    const state = join(dir, 'state');
    const bin = join(dir, 'bin');
    const tls = join(dir, 'tls');
    const out = join(dir, 'out');
    for (const d of [join(repo, 'deploy'), state, bin, tls]) mkdirSync(d, { recursive: true });
    cpSync(join(repoRoot, 'deploy/backup'), join(repo, 'deploy/backup'), { recursive: true });
    cpSync(join(repoRoot, 'deploy/uninstall.sh'), join(repo, 'deploy/uninstall.sh'));
    writeFileSync(
      join(bin, 'docker'),
      `#!/bin/sh\nif [ "$1" = compose ]; then shift; while [ "$1" = --env-file ] || [ "$1" = -f ]; do shift 2; done; set -- compose "$@"; fi\nexec node "${join(repo, 'deploy/backup/test/fake-docker.mjs')}" "$@"\n`,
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
    for (const v of [...PROJECT_VOLUMES.map((x) => `p_${x}`), ...OTHERS])
      mkdirSync(join(state, 'volumes', v), { recursive: true });
    writeFileSync(join(state, 'volumes/p_vault-init-data/unseal-key'), 'UNSEAL');
    writeFileSync(join(state, 'volumes/other_vault-data/keep'), 'other project');
    mkdirSync(join(repo, 'db/migrations'), { recursive: true });
    writeFileSync(join(repo, 'db/migrations/0001_init.sql'), '-- x\n');
    writeFileSync(join(repo, '.env'), `MAGNET_DOMAIN=${DOMAIN}\nTEMPORAL_PAYLOAD_KEY=k1:SECRET\n`);
    mkdirSync(join(tls, 'ca'), { recursive: true });
    writeFileSync(join(tls, 'ca/ca.key'), 'CA-KEY');
    mkdirSync(join(repo, 'deploy/rendered/realm'), { recursive: true });
    writeFileSync(join(repo, 'deploy/rendered/realm/magnet-realm.json'), '{}');
    mkdirSync(join(repo, '.agent-vm-image'), { recursive: true });
    writeFileSync(join(repo, '.agent-vm-image/rootfs'), 'x');
    writeFileSync(join(repo, '.env.restore.AbC123'), 'leftover env');
    mkdirSync(join(out, '.magnet-restore.Zz9'), { recursive: true });
    writeFileSync(join(out, '.magnet-restore.Zz9/backup.tar.age'), 'encrypted copy');
    return { dir, repo, state, tls, out, env };
  }

  const run = (inst, args, extraEnv = {}) =>
    spawnSync('bash', [join(inst.repo, 'deploy/uninstall.sh'), ...args], {
      env: { ...inst.env, ...extraEnv },
      encoding: 'utf8',
      input: '',
    });
  const runTty = (inst, answers, args, extraEnv = {}) =>
    spawnSync(
      'python3',
      ['-c', PTY, answers, 'bash', join(inst.repo, 'deploy/uninstall.sh'), ...args],
      {
        env: { ...inst.env, ...extraEnv },
        encoding: 'utf8',
      },
    );
  const calls = (inst) =>
    existsSync(join(inst.state, 'calls.log'))
      ? readFileSync(join(inst.state, 'calls.log'), 'utf8').split('\n').filter(Boolean)
      : [];
  const volumes = (inst) => readdirSync(join(inst.state, 'volumes')).sort();
  const makeBackup = (inst) => {
    const r = spawnSync(
      'bash',
      [
        join(inst.repo, 'deploy/backup/backup.sh'),
        '--recipient',
        pub,
        '--allow-legacy-recipient',
        '--out',
        inst.out,
        '--keep-running',
      ],
      { env: inst.env, encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    return readdirSync(inst.out).find((f) => f.endsWith('.tar.age'));
  };
  function assertIntact(inst) {
    assert.deepEqual(volumes(inst), [...PROJECT_VOLUMES.map((v) => `p_${v}`), ...OTHERS].sort());
    for (const f of ['.env', 'deploy/rendered/realm/magnet-realm.json', '.agent-vm-image/rootfs']) {
      assert.ok(existsSync(join(inst.repo, f)), f);
    }
    assert.ok(existsSync(join(inst.tls, 'ca/ca.key')));
  }
  const noRm = (inst) =>
    assert.ok(!calls(inst).some((c) => /^volume rm/.test(c)), calls(inst).join('\n'));

  describe('--uninstall', () => {
    test('runs down without -v and keeps everything, and says so', () => {
      const inst = makeInstall();
      const r = run(inst, ['--uninstall']);
      assert.equal(r.status, 0, r.stderr);
      const down = calls(inst).filter((c) => /^compose down/.test(c));
      assert.deepEqual(down, ['compose down']);
      noRm(inst);
      assertIntact(inst);
      assert.match(r.stdout, /These are kept/);
      assert.match(r.stdout, /\.env/);
      assert.match(r.stdout, /TLS directory/);
      assert.match(r.stdout, /deploy\/rendered and \.agent-vm-image/);
    });
    const projectsSeen = (inst) =>
      existsSync(join(inst.state, 'projects.log'))
        ? readFileSync(join(inst.state, 'projects.log'), 'utf8').split('\n').filter(Boolean)
        : [];
    const envProject = (inst, name) => {
      appendFileSync(join(inst.repo, '.env'), `COMPOSE_PROJECT_NAME=${name}\n`);
      delete inst.env.COMPOSE_PROJECT_NAME;
    };
    test('passes the Compose project to docker compose with -p', () => {
      const inst = makeInstall();
      assert.equal(run(inst, ['--uninstall']).status, 0);
      assert.deepEqual(projectsSeen(inst), ['project p']);
    });
    test('takes the Compose project from .env when the environment has none', () => {
      const inst = makeInstall();
      envProject(inst, 'zed');
      assert.equal(run(inst, ['--uninstall']).status, 0);
      assert.deepEqual(projectsSeen(inst), ['project zed']);
    });
    test('an environment value equal to the one in .env is accepted', () => {
      const inst = makeInstall();
      envProject(inst, 'zed');
      inst.env.COMPOSE_PROJECT_NAME = 'zed';
      assert.equal(run(inst, ['--uninstall']).status, 0);
      assert.deepEqual(projectsSeen(inst), ['project zed']);
    });
    test('an environment value with no project in .env is used and warned about unless it is the directory name', () => {
      const inst = makeInstall();
      inst.env.COMPOSE_PROJECT_NAME = 'shell';
      const r = run(inst, ['--uninstall']);
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stderr,
        /uninstall: warning: COMPOSE_PROJECT_NAME is 'shell' in the environment/,
      );
      assert.match(r.stderr, /directory-name default 'p'/);
      assert.deepEqual(projectsSeen(inst), ['project shell']);
      const same = makeInstall();
      const rs = run(same, ['--uninstall']);
      assert.equal(rs.status, 0, rs.stderr);
      assert.doesNotMatch(rs.stderr, /warning: COMPOSE_PROJECT_NAME/);
    });
    test('--purge refuses an environment project that .env does not name, before docker runs', () => {
      const inst = makeInstall();
      inst.env.COMPOSE_PROJECT_NAME = 'shell';
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /--purge would delete the volumes of project 'shell'/);
      assert.match(r.stderr, /unset COMPOSE_PROJECT_NAME/);
      assert.equal(calls(inst).length, 0);
      assertIntact(inst);
      assert.ok(existsSync(join(inst.repo, '.env')));
    });
    test('--purge accepts the environment project when .env names the same one', () => {
      const inst = makeInstall();
      const dir = join(inst.state, 'volumes');
      for (const v of readdirSync(dir)) {
        if (v.startsWith('p_') && PROJECT_VOLUMES.includes(v.slice(2)))
          renameSync(join(dir, v), join(dir, v.replace(/^p_/, 'zed_')));
      }
      envProject(inst, 'zed');
      inst.env.COMPOSE_PROJECT_NAME = 'zed';
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(
        calls(inst)
          .filter((c) => /^volume rm/.test(c))
          .sort(),
        PROJECT_VOLUMES.map((v) => `volume rm -- zed_${v}`).sort(),
      );
      assert.deepEqual(volumes(inst), [...OTHERS].sort());
    });
    test('an environment value that differs from .env is refused before docker compose runs', () => {
      const inst = makeInstall();
      envProject(inst, 'zed');
      inst.env.COMPOSE_PROJECT_NAME = 'shell';
      for (const mode of [
        ['--uninstall'],
        ['--purge', '--no-backup', '--confirm-domain', DOMAIN],
      ]) {
        const r = run(inst, mode);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /'shell' in the environment but 'zed'/);
        assert.match(r.stderr, /unset COMPOSE_PROJECT_NAME/);
      }
      assert.equal(calls(inst).length, 0);
      assertIntact(inst);
    });
    test('a bad project name is refused before docker compose runs', () => {
      const inst = makeInstall();
      envProject(inst, 'Bad Name');
      for (const mode of [
        ['--uninstall'],
        ['--purge', '--no-backup', '--confirm-domain', DOMAIN],
      ]) {
        const r = run(inst, mode);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /not a plain name/);
      }
      assert.equal(calls(inst).length, 0);
      assertIntact(inst);
    });
    test('--purge deletes the volumes of the project named in .env', () => {
      const inst = makeInstall();
      const dir = join(inst.state, 'volumes');
      for (const v of readdirSync(dir)) {
        if (v.startsWith('p_') && PROJECT_VOLUMES.includes(v.slice(2)))
          renameSync(join(dir, v), join(dir, v.replace(/^p_/, 'zed_')));
      }
      envProject(inst, 'zed');
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(volumes(inst), [...OTHERS].sort());
      assert.deepEqual(projectsSeen(inst), ['project zed', 'project zed']);
    });
    test('refuses purge options, and an install with no .env', () => {
      const inst = makeInstall();
      for (const extra of [
        ['--no-backup'],
        ['--confirm-domain', DOMAIN],
        ['--out', inst.out],
        ['--purge'],
      ]) {
        const r = run(inst, ['--uninstall', ...extra]);
        assert.notEqual(r.status, 0, extra.join(' '));
      }
      assert.equal(calls(inst).length, 0);
      rmSync(join(inst.repo, '.env'));
      assert.notEqual(run(inst, ['--uninstall']).status, 0);
    });
    test('does nothing without a mode, and rejects unknown options', () => {
      const inst = makeInstall();
      assert.notEqual(run(inst, []).status, 0);
      assert.notEqual(run(inst, ['--nuke']).status, 0);
      assert.equal(calls(inst).length, 0);
    });
  });

  describe('--purge gates (nothing is deleted)', () => {
    test('needs --out or --no-backup', () => {
      const inst = makeInstall();
      const r = run(inst, ['--purge', '--confirm-domain', DOMAIN]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /--out DIR .* or --no-backup/);
      assertIntact(inst);
      assert.equal(calls(inst).length, 0);
    });
    test('without a terminal it refuses unless --confirm-domain matches', () => {
      const inst = makeInstall();
      const r = run(inst, ['--purge', '--no-backup']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /no terminal/);
      const bad = run(inst, ['--purge', '--no-backup', '--confirm-domain', 'other.example.com']);
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, /not the MAGNET_DOMAIN/);
      assertIntact(inst);
      assert.equal(calls(inst).length, 0);
    });
    test('it prints the vault-init-data warning before the confirmation', () => {
      const inst = makeInstall();
      const r = run(inst, ['--purge', '--no-backup']);
      assert.match(r.stderr, /vault-init-data holds the Vault unseal key/);
      assert.match(r.stderr, /every provider API key stored in Vault is gone/);
    });
    test('no backup in --out, an old one, an empty or damaged one, or one without .sha256: refused', () => {
      const inst = makeInstall();
      const args = ['--purge', '--out', inst.out, '--confirm-domain', DOMAIN];
      let r = run(inst, args);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /no magnet-backup/);
      const file = makeBackup(inst);
      const path = join(inst.out, file);
      const old = new Date('2020-01-01T00:00:00Z');
      const staleName = 'magnet-backup-20200101T000000Z.tar.age';
      rmSync(path);
      rmSync(`${path}.sha256`);
      writeFileSync(join(inst.out, staleName), 'x');
      writeFileSync(join(inst.out, `${staleName}.sha256`), 'x');
      utimesSync(join(inst.out, staleName), old, old);
      r = run(inst, args);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /older than 24 hours/);
      rmSync(join(inst.out, staleName));
      rmSync(join(inst.out, `${staleName}.sha256`));
      const stamp = file;
      writeFileSync(join(inst.out, stamp), 'data');
      r = run(inst, args);
      assert.match(r.stderr, /sha256 is missing or empty/);
      writeFileSync(join(inst.out, `${stamp}.sha256`), `${'0'.repeat(64)}  ${stamp}\n`);
      r = run(inst, args);
      assert.match(r.stderr, /does not match/);
      writeFileSync(path, '');
      r = run(inst, args);
      assert.match(r.stderr, /is empty/);
      assertIntact(inst);
      noRm(inst);
    });
    test('the age is read from the file NAME, not the mtime', () => {
      const inst = makeInstall();
      const file = makeBackup(inst);
      const old = new Date('2020-01-01T00:00:00Z');
      utimesSync(join(inst.out, file), old, old);
      const r = run(inst, ['--purge', '--out', inst.out, '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    });
    test('a backup dated in the future, or named like a backup but not one, is refused', () => {
      const inst = makeInstall();
      mkdirSync(inst.out, { recursive: true });
      for (const name of [
        'magnet-backup-29990101T000000Z.tar.age',
        'magnet-backup-x.tar.age',
        'backup.tar.age',
      ]) {
        writeFileSync(join(inst.out, name), 'data');
        writeFileSync(join(inst.out, `${name}.sha256`), 'x');
      }
      const r = run(inst, ['--purge', '--out', inst.out, '--confirm-domain', DOMAIN]);
      assert.notEqual(r.status, 0);
      assertIntact(inst);
    });
    test('the TLS directory may not be the root, the home directory or the checkout', () => {
      const inst = makeInstall();
      for (const dir of ['/', inst.repo, dirname(inst.repo), process.env.HOME ?? '/root']) {
        const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN], {
          MAGNET_TLS_DIR: dir,
        });
        assert.notEqual(r.status, 0, dir);
        assert.match(r.stderr, /refusing to delete/);
      }
      assertIntact(inst);
      assert.equal(calls(inst).length, 0);
    });
    test('docker compose down failing, or no volume list, deletes nothing', () => {
      const inst = makeInstall();
      const args = ['--purge', '--no-backup', '--confirm-domain', DOMAIN];
      let r = run(inst, args, { FAKE_DOCKER_DOWN_RC: '1' });
      assert.notEqual(r.status, 0);
      r = run(inst, args, { FAKE_DOCKER_CONFIG_RC: '1' });
      assert.notEqual(r.status, 0);
      r = run(inst, args, { FAKE_DOCKER_VOLUMES: 'something-else' });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /not the Compose project/);
      assertIntact(inst);
      noRm(inst);
    });
  });

  describe('--purge', () => {
    test('deletes exactly the 12 volumes of the project and the install files, nothing else', () => {
      const inst = makeInstall();
      const file = makeBackup(inst);
      const r = run(inst, ['--purge', '--out', inst.out, '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(
        volumes(inst),
        [...OTHERS].sort(),
        'other projects and look-alikes are kept',
      );
      assert.equal(
        readFileSync(join(inst.state, 'volumes/other_vault-data/keep'), 'utf8'),
        'other project',
      );
      const rm = calls(inst).filter((c) => /^volume rm/.test(c));
      assert.deepEqual(rm.sort(), PROJECT_VOLUMES.map((v) => `volume rm -- p_${v}`).sort());
      assert.ok(
        !calls(inst).some(
          (c) =>
            /prune|compose down -v|down -v|--volumes$/.test(c) &&
            !/^compose config --volumes$/.test(c),
        ),
      );
      assert.deepEqual(
        calls(inst).filter((c) => /^compose down/.test(c)),
        ['compose down'],
      );
      const c = calls(inst);
      assert.ok(
        c.findIndex((x) => x === 'compose config --volumes') <
          c.findIndex((x) => x === 'compose down'),
      );
      assert.ok(
        c.findIndex((x) => x === 'compose down') < c.findIndex((x) => /^volume rm/.test(x)),
      );
      for (const f of ['.env', 'deploy/rendered', '.agent-vm-image', '.env.restore.AbC123']) {
        assert.ok(!existsSync(join(inst.repo, f)), f);
      }
      assert.ok(!existsSync(inst.tls), 'TLS directory');
      assert.ok(!existsSync(join(inst.out, '.magnet-restore.Zz9')), 'leftover restore directory');
      assert.ok(existsSync(join(inst.out, file)) && existsSync(join(inst.out, `${file}.sha256`)));
      assert.ok(existsSync(join(inst.repo, 'deploy/uninstall.sh')), 'the checkout stays');
      assert.match(r.stdout, /Deleting is not scrubbing/);
      assert.match(r.stdout, /Rotate where each was issued/);
      assert.match(r.stdout, /Let's Encrypt account key/);
      assert.match(r.stdout, /were not touched/);
      assert.match(r.stdout, /did not look for the age private key/);
    });

    test('--no-backup purges with the loud warning', () => {
      const inst = makeInstall();
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /NO backup is required/);
      assert.match(r.stdout, /Vault contents and TEMPORAL_PAYLOAD_KEY are gone/);
      assert.deepEqual(volumes(inst), [...OTHERS].sort());
    });

    test('a volume that cannot be removed fails the run and says which, and the others are still tried', () => {
      const inst = makeInstall();
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN], {
        FAKE_DOCKER_VOLUME_RM_FAIL: 'p_minio-data',
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /could not remove volume p_minio-data/);
      assert.ok(volumes(inst).includes('p_minio-data'));
      assert.ok(!volumes(inst).includes('p_vault-data'));
    });

    test('a volume that is already gone is not an error', () => {
      const inst = makeInstall();
      rmSync(join(inst.state, 'volumes/p_proxy-data'), { recursive: true });
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /no volume p_proxy-data/);
    });

    test('matches volume names exactly: a look-alike does not make a missing volume "exist"', () => {
      const inst = makeInstall();
      rmSync(join(inst.state, 'volumes/p_vault-data'), { recursive: true });
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(
        !calls(inst).includes('volume rm -- p_vault-data'),
        'no rm of a volume that is not there',
      );
      assert.ok(volumes(inst).includes('p_vault-data-old'));
    });

    test('a hostile volume name from the list is refused before anything is deleted', () => {
      const inst = makeInstall();
      const r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN], {
        FAKE_DOCKER_VOLUMES: `${PROJECT_VOLUMES.join(',')},../x`,
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /unexpected volume name/);
      assertIntact(inst);
    });

    test('the identity file is left alone unless --identity is given and confirmed twice', () => {
      const inst = makeInstall();
      const keyCopy = join(inst.dir, 'restore-key.txt');
      cpSync(identity, keyCopy);
      let r = run(inst, ['--purge', '--no-backup', '--confirm-domain', DOMAIN]);
      assert.equal(r.status, 0);
      assert.ok(existsSync(keyCopy), 'not looked for, not removed');
      const inst2 = makeInstall();
      const key2 = join(inst2.dir, 'restore-key.txt');
      cpSync(identity, key2);
      r = run(inst2, ['--purge', '--no-backup', '--confirm-domain', DOMAIN, '--identity', key2]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /--confirm-delete-identity/);
      assert.ok(existsSync(key2));
      assertIntact(inst2);
      r = run(inst2, [
        '--purge',
        '--no-backup',
        '--confirm-domain',
        DOMAIN,
        '--identity',
        key2,
        '--confirm-delete-identity',
      ]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(key2));
      assert.ok(existsSync(identity), 'only the named path is removed');
    });

    test('--identity must be a regular file', () => {
      const inst = makeInstall();
      const r = run(inst, [
        '--purge',
        '--no-backup',
        '--confirm-domain',
        DOMAIN,
        '--identity',
        inst.dir,
        '--confirm-delete-identity',
      ]);
      assert.notEqual(r.status, 0);
      assertIntact(inst);
    });

    test('--max-backup-hours is bounded', () => {
      const inst = makeInstall();
      for (const h of ['0', '721', 'x', '1;ls']) {
        const r = run(inst, [
          '--purge',
          '--no-backup',
          '--confirm-domain',
          DOMAIN,
          '--max-backup-hours',
          h,
        ]);
        assert.notEqual(r.status, 0, h);
      }
      assertIntact(inst);
    });
  });

  describe('--purge reads MAGNET_TLS_DIR from .env (infosec M1 on #1094)', () => {
    function envOnlyInstall(value) {
      const inst = makeInstall();
      delete inst.env.MAGNET_TLS_DIR;
      const envFile = join(inst.repo, '.env');
      writeFileSync(envFile, `${readFileSync(envFile, 'utf8')}MAGNET_TLS_DIR=${value}\n`);
      return inst;
    }
    const args = ['--purge', '--no-backup', '--confirm-domain', DOMAIN];

    test('a directory named only in .env is deleted, so the CA and signing keys do not stay behind', () => {
      const inst = makeInstall();
      delete inst.env.MAGNET_TLS_DIR;
      const custom = join(inst.dir, 'custom-tls');
      mkdirSync(join(custom, 'ca'), { recursive: true });
      writeFileSync(join(custom, 'ca/ca.key'), 'CA-KEY');
      const envFile = join(inst.repo, '.env');
      appendFileSync(envFile, `MAGNET_TLS_DIR=${custom}\n`);
      const r = run(inst, args);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(custom), 'the TLS directory of .env is deleted');
      assert.ok(!existsSync(envFile));
    });

    test('a relative value in .env is taken from the checkout', () => {
      const inst = envOnlyInstall('state/tls-rel');
      mkdirSync(join(inst.repo, 'state/tls-rel/ca'), { recursive: true });
      writeFileSync(join(inst.repo, 'state/tls-rel/ca/ca.key'), 'CA-KEY');
      const r = run(inst, args);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(join(inst.repo, 'state/tls-rel')));
    });

    test('quotes and a trailing CR around the .env value are removed', () => {
      const inst = envOnlyInstall('"tls-q"\r');
      mkdirSync(join(inst.repo, 'tls-q/ca'), { recursive: true });
      writeFileSync(join(inst.repo, 'tls-q/ca/ca.key'), 'CA-KEY');
      const r = run(inst, args);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(join(inst.repo, 'tls-q')));
    });

    test('Compose spellings with spaces or a colon are read, not skipped (infosec L1)', () => {
      const forms = ['MAGNET_TLS_DIR = @@', 'MAGNET_TLS_DIR: @@', '  export MAGNET_TLS_DIR =  @@'];
      for (const [i, form] of forms.entries()) {
        const inst = makeInstall();
        delete inst.env.MAGNET_TLS_DIR;
        const custom = join(inst.dir, `custom-tls-${i}`);
        mkdirSync(join(custom, 'ca'), { recursive: true });
        writeFileSync(join(custom, 'ca/ca.key'), 'CA-KEY');
        appendFileSync(join(inst.repo, '.env'), `${form.replace('@@', custom)}\n`);
        const r = run(inst, args);
        assert.equal(r.status, 0, form + r.stdout + r.stderr);
        assert.ok(!existsSync(custom), `${form}: the TLS directory is deleted`);
      }
    });

    test('a shell value that differs from .env is refused and nothing is deleted', () => {
      const inst = envOnlyInstall('elsewhere');
      const r = run(inst, args, { MAGNET_TLS_DIR: inst.tls });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /in this shell but .* in \.env/);
      assert.doesNotMatch(r.stdout, /purged/);
      assertIntact(inst);
      assert.equal(calls(inst).length, 0);
    });

    test('the same value in the shell and in .env is accepted (a trailing slash does not matter)', () => {
      const inst = envOnlyInstall(`${join(makeInstall().dir, 'x')}`);
      const same = join(inst.dir, 'tls');
      const envFile = join(inst.repo, '.env');
      writeFileSync(
        envFile,
        readFileSync(envFile, 'utf8').replace(/MAGNET_TLS_DIR=.*\n/, `MAGNET_TLS_DIR=${same}/\n`),
      );
      const r = run(inst, args, { MAGNET_TLS_DIR: same });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(inst.tls));
    });

    test('a value that cannot be read as one path is refused, with nothing deleted and no "purged"', () => {
      for (const value of ['${HOME}/tls', '$TLS_ROOT/tls', 'a b', '/x/../etc', '`id`', 'a#b']) {
        const inst = envOnlyInstall(value);
        const r = run(inst, args);
        assert.notEqual(r.status, 0, value);
        assert.match(r.stderr, /not one plain path/, value);
        assert.doesNotMatch(r.stdout, /purged/, value);
        assertIntact(inst);
        assert.ok(existsSync(join(inst.tls, 'ca/ca.key')), value);
        assert.equal(calls(inst).length, 0, value);
      }
    });

    test('the root, the home directory or the checkout named in .env is refused', () => {
      for (const value of ['/', '/.', 'REPO', 'HOME']) {
        const inst = envOnlyInstall('x');
        const target =
          value === 'REPO' ? inst.repo : value === 'HOME' ? (process.env.HOME ?? '/root') : value;
        const envFile = join(inst.repo, '.env');
        writeFileSync(
          envFile,
          readFileSync(envFile, 'utf8').replace(
            'MAGNET_TLS_DIR=x',
            () => `MAGNET_TLS_DIR=${target}`,
          ),
        );
        const r = run(inst, args);
        assert.notEqual(r.status, 0, value);
        assert.match(r.stderr, /refusing to delete/, value);
        assertIntact(inst);
      }
    });

    test("a '.' component after a directory name is refused, from .env and from the shell, and the keys stay", () => {
      for (const where of ['env', 'shell']) {
        for (const tail of ['/.', '/./', '//.', '/./ca']) {
          const value = 'tls-link' + tail;
          const label = where + ' ' + value;
          const inst = where === 'env' ? envOnlyInstall(value) : makeInstall();
          const real = join(inst.dir, 'real-tls-' + where);
          mkdirSync(join(real, 'ca'), { recursive: true });
          writeFileSync(join(real, 'ca/ca.key'), 'CA-KEY');
          symlinkSync(real, join(inst.repo, 'tls-link'));
          const r = run(inst, args, where === 'shell' ? { MAGNET_TLS_DIR: value } : {});
          assert.notEqual(r.status, 0, label);
          assert.match(r.stderr, /has a '\.' component/, label);
          assert.match(r.stderr, /Nothing was changed/, label);
          assert.doesNotMatch(r.stdout + r.stderr, /uninstall: purged/, label);
          assert.ok(existsSync(join(real, 'ca/ca.key')), label);
          assert.ok(lstatSync(join(inst.repo, 'tls-link')).isSymbolicLink(), label);
          assertIntact(inst);
          assert.equal(calls(inst).length, 0, label);
        }
      }
    });

    test("a leading './' in .env is still read as a plain relative path", () => {
      const inst = envOnlyInstall('./state/tls-dot');
      mkdirSync(join(inst.repo, 'state/tls-dot/ca'), { recursive: true });
      writeFileSync(join(inst.repo, 'state/tls-dot/ca/ca.key'), 'CA-KEY');
      const r = run(inst, args);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(join(inst.repo, 'state/tls-dot')));
    });

    test('a symbolic link as the TLS directory is refused, and the keys it points to stay (infosec L1)', () => {
      const inst = envOnlyInstall('tls-link');
      const real = join(inst.dir, 'real-tls');
      mkdirSync(join(real, 'ca'), { recursive: true });
      writeFileSync(join(real, 'ca/ca.key'), 'CA-KEY');
      symlinkSync(real, join(inst.repo, 'tls-link'));
      const r = run(inst, args);
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /is a symbolic link/);
      assert.match(r.stderr, /Nothing was changed/);
      assert.doesNotMatch(r.stdout + r.stderr, /uninstall: purged/);
      assert.ok(existsSync(join(real, 'ca/ca.key')));
      assert.ok(lstatSync(join(inst.repo, 'tls-link')).isSymbolicLink());
      assertIntact(inst);
      assert.equal(calls(inst).length, 0);
    });

    test('a symbolic link written with trailing slashes is still refused (infosec I1 on #1106)', () => {
      const inst = envOnlyInstall('tls-link//');
      const real = join(inst.dir, 'real-tls');
      mkdirSync(join(real, 'ca'), { recursive: true });
      writeFileSync(join(real, 'ca/ca.key'), 'CA-KEY');
      symlinkSync(real, join(inst.repo, 'tls-link'));
      const r = run(inst, args);
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /is a symbolic link/);
      assert.match(r.stderr, /Nothing was changed/);
      assert.ok(existsSync(join(real, 'ca/ca.key')));
      assert.ok(lstatSync(join(inst.repo, 'tls-link')).isSymbolicLink());
      assertIntact(inst);
      assert.equal(calls(inst).length, 0);
    });

    test('a missing TLS directory is refused with nothing deleted, not reported as purged (infosec L1)', () => {
      const inst = envOnlyInstall('tls-gone');
      const r = run(inst, args);
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /does not exist or is not a directory/);
      assert.match(r.stderr, /mkdir the path and rerun/);
      assert.match(r.stderr, /Nothing was changed/);
      assert.doesNotMatch(r.stdout + r.stderr, /uninstall: purged/);
      assertIntact(inst);
      assert.equal(calls(inst).length, 0);
    });

    test('a TLS directory that cannot be deleted makes --purge exit non-zero and not say purged', (t) => {
      if (process.getuid?.() === 0) return t.skip('root can delete a read-only directory');
      const inst = envOnlyInstall('tls-stuck');
      const stuck = join(inst.repo, 'tls-stuck');
      mkdirSync(join(stuck, 'ca'), { recursive: true });
      writeFileSync(join(stuck, 'ca/ca.key'), 'CA-KEY');
      chmodSync(join(stuck, 'ca'), 0o500);
      try {
        const r = run(inst, args);
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stderr, /COULD NOT REMOVE .*tls-stuck/);
        assert.ok(existsSync(join(stuck, 'ca/ca.key')), 'the leftover is really still there');
        assert.doesNotMatch(r.stdout + r.stderr, /uninstall: purged/);
        assert.match(r.stdout + r.stderr, /did NOT finish purging/);
      } finally {
        chmodSync(join(stuck, 'ca'), 0o700);
      }
    });

    test('"removed .env" is printed only when the delete worked (infosec I2)', (t) => {
      if (process.getuid?.() === 0) return t.skip('root can delete in a read-only directory');
      const inst = envOnlyInstall('tls-i2');
      mkdirSync(join(inst.repo, 'tls-i2'));
      chmodSync(inst.repo, 0o500);
      try {
        const r = run(inst, args);
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stderr, /COULD NOT REMOVE .*\.env/);
        assert.doesNotMatch(r.stdout, /removed .*\/\.env\n/);
        assert.ok(existsSync(join(inst.repo, '.env')));
      } finally {
        chmodSync(inst.repo, 0o700);
      }
    });

    test('--uninstall names the directory from .env', () => {
      const inst = envOnlyInstall('state/tls-rel');
      const r = run(inst, ['--uninstall']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes(join(inst.repo, 'state/tls-rel')), r.stdout);
    });
  });

  describe('--purge on a terminal', { skip: !hasPython && 'python3 not installed' }, () => {
    test('typing the domain purges; typing anything else changes nothing', () => {
      const inst = makeInstall();
      let r = runTty(inst, 'wrong.example.com', ['--purge', '--no-backup']);
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stdout, /not confirmed/);
      assertIntact(inst);
      r = runTty(inst, DOMAIN, ['--purge', '--no-backup']);
      assert.equal(r.status, 0, r.stdout);
      assert.deepEqual(volumes(inst), [...OTHERS].sort());
    });
    test('the identity file needs the words DELETE KEY on a terminal', () => {
      const inst = makeInstall();
      const key = join(inst.dir, 'restore-key.txt');
      cpSync(identity, key);
      let r = runTty(inst, `${DOMAIN}|nope`, ['--purge', '--no-backup', '--identity', key]);
      assert.notEqual(r.status, 0, r.stdout);
      assert.ok(existsSync(key));
      assertIntact(inst);
      r = runTty(inst, `${DOMAIN}|DELETE KEY`, ['--purge', '--no-backup', '--identity', key]);
      assert.equal(r.status, 0, r.stdout);
      assert.ok(!existsSync(key));
    });
  });

  test('the script text keeps the rules of the design check', () => {
    const code = readFileSync(join(repoRoot, 'deploy/uninstall.sh'), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');
    assert.doesNotMatch(
      code,
      /set -x|docker volume prune|system prune|down -v|down --volumes|rm -rf "?\$ROOT"?\s|shred -/,
    );
    assert.doesNotMatch(code, /grep -E[^\n]*volume|grep [^\n]*\$\{?project/);
    assert.doesNotMatch(code, /compose "?(logs|exec)|compose config(?! --volumes)/);
    assert.match(code, /--env-file \.env --env-file deploy\/compose\/production\.env/);
    assert.match(code, /-f docker-compose\.yml -f deploy\/compose\/proxy\.yml/);
    assert.match(code, /docker volume rm --/);
    assert.match(code, /grep -Fxq/);
  });
});
