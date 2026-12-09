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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// deploy/install.sh --pull (prebuilt ghcr images). The REAL script runs against a scratch copy of the repository
// with a fake `docker` (and `ss`, `uname`) first on PATH. The fake answers the preflight, records every call
// and can fail a `docker pull`. Nothing here proves that Docker, Compose or ghcr behave that way.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOMAIN = 'magnet.example.com';
const TAG = 'a'.repeat(40);

const FAKE_DOCKER = `#!/bin/sh
{ printf 'CALL'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; } >>"$FAKE_DOCKER_LOG"
case "$1" in
  pull)
    case "$FAKE_DOCKER_PULL_FAIL" in
      "") exit 0 ;;
      all) echo "Error response from daemon: denied" >&2; exit 1 ;;
      *) case "$*" in *"$FAKE_DOCKER_PULL_FAIL"*) echo "Error response from daemon: denied" >&2; exit 1 ;; esac; exit 0 ;;
    esac ;;
esac
exit 0
`;

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** A scratch repository with the files install.sh reads and the fakes. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-pull-'));
  tmpDirs.push(dir);
  mkdirSync(join(dir, 'deploy/compose'), { recursive: true });
  mkdirSync(join(dir, 'infra/keycloak'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  for (const f of [
    'deploy/install.sh',
    'deploy/env-gen.sh',
    'deploy/compose/services.generated.yml',
    'infra/keycloak/magnet-realm.json',
  ])
    cpSync(join(root, f), join(dir, f));
  const exe = (name, text) => {
    writeFileSync(join(dir, 'bin', name), text);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  exe('docker', FAKE_DOCKER);
  exe('ss', '#!/bin/sh\nexit 0\n');
  exe('uname', '#!/bin/sh\necho x86_64\n');
  writeFileSync(join(dir, 'os-release'), 'ID=ubuntu\nVERSION_ID="24.04"\n');
  const log = join(dir, 'docker.log');
  writeFileSync(log, '');
  const baseEnv = {
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    HOME: dir,
    MAGNET_OS_RELEASE_FILE: join(dir, 'os-release'),
    MAGNET_MIN_DISK_GIB: '0',
    MAGNET_MIN_MEM_MIB: '0',
    FAKE_DOCKER_LOG: log,
  };
  return {
    dir,
    run: (args, extraEnv = {}) =>
      spawnSync('bash', [join(dir, 'deploy/install.sh'), ...args], {
        encoding: 'utf8',
        env: { ...baseEnv, ...extraEnv },
      }),
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('CALL')),
    envText: () => readFileSync(join(dir, '.env'), 'utf8'),
    hasEnv: () => {
      try {
        statSync(join(dir, '.env'));
        return true;
      } catch {
        return false;
      }
    },
  };
}
const base = ['--domain', DOMAIN, '--no-kvm', '--skip-dns-check'];
const pulls = (h) => h.calls().filter((c) => c.startsWith('CALL [pull]'));
const composeCalls = (h, sub) =>
  h.calls().filter((c) => c.startsWith('CALL [compose]') && c.includes(`[${sub}]`));

describe('install.sh --pull', () => {
  test('pulls every Magnet image but web-app at the tag, then builds only web-app and runs up without --build', () => {
    const h = harness();
    const r = h.run([...base, '--pull', '--image-tag', TAG]);
    assert.equal(r.status, 0, r.stderr);
    const names = pulls(h).map((c) => c.match(/\[(ghcr\.io\/scd-24\/magnet-[a-z-]+):([^\]]+)\]/));
    assert.ok(names.every(Boolean));
    assert.ok(names.length >= 16, `only ${names.length} images pulled`);
    assert.ok(names.every((m) => m[2] === TAG));
    const repos = names.map((m) => m[1]);
    assert.equal(new Set(repos).size, repos.length, 'an image was pulled twice');
    assert.ok(repos.includes('ghcr.io/scd-24/magnet-platform-api'));
    assert.ok(repos.includes('ghcr.io/scd-24/magnet-migrator'));
    assert.ok(!repos.includes('ghcr.io/scd-24/magnet-web-app'), 'web-app has the domain baked in');
    const builds = composeCalls(h, 'build');
    assert.equal(builds.length, 1);
    assert.match(builds[0], /\[build\] \[web-app\]$/);
    const ups = composeCalls(h, 'up');
    assert.equal(ups.length, 1);
    assert.match(ups[0], /\[up\] \[-d\]$/);
    assert.doesNotMatch(ups[0], /--build/);
    assert.match(r.stdout, /install: started/);
  });

  test('writes the tag into .env, so compose and update.sh see it', () => {
    const h = harness();
    assert.equal(h.run([...base, '--pull', '--image-tag', TAG]).status, 0);
    assert.match(h.envText(), new RegExp(`^MAGNET_IMAGE_TAG=${TAG}$`, 'm'));
  });

  test('takes the tag from MAGNET_IMAGE_TAG; --image-tag wins over it', () => {
    const h = harness();
    assert.equal(h.run([...base, '--pull'], { MAGNET_IMAGE_TAG: 'v1.2.3' }).status, 0);
    assert.match(h.envText(), /^MAGNET_IMAGE_TAG=v1\.2\.3$/m);
    assert.ok(pulls(h).every((c) => c.includes(':v1.2.3]')));
    const g = harness();
    assert.equal(
      g.run([...base, '--pull', '--image-tag=v2'], { MAGNET_IMAGE_TAG: 'v1' }).status,
      0,
    );
    assert.match(g.envText(), /^MAGNET_IMAGE_TAG=v2$/m);
  });

  test('without --pull the default is unchanged: build from source, no pull, no tag in .env', () => {
    const h = harness();
    const r = h.run(base);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pulls(h).length, 0);
    const ups = composeCalls(h, 'up');
    assert.equal(ups.length, 1);
    assert.match(ups[0], /\[up\] \[-d\] \[--build\]$/);
    assert.equal(composeCalls(h, 'build').length, 0);
    assert.doesNotMatch(h.envText(), /MAGNET_IMAGE_TAG/);
  });

  test('MAGNET_IMAGE_TAG in the environment alone does not turn --pull on', () => {
    const h = harness();
    assert.equal(h.run(base, { MAGNET_IMAGE_TAG: 'v1' }).status, 0);
    assert.equal(pulls(h).length, 0);
    assert.doesNotMatch(h.envText(), /MAGNET_IMAGE_TAG/);
  });

  describe('refuses before anything is written or started', () => {
    for (const [name, args, env, message] of [
      ['no tag at all', ['--pull'], {}, /--pull needs an image tag/],
      [
        'an empty MAGNET_IMAGE_TAG',
        ['--pull'],
        { MAGNET_IMAGE_TAG: '' },
        /--pull needs an image tag/,
      ],
      ['tag dev', ['--pull', '--image-tag', 'dev'], {}, /not a pinned release/],
      ['tag latest', ['--pull', '--image-tag', 'LATEST'], {}, /not a pinned release/],
      ['a tag with a space', ['--pull', '--image-tag', 'a b'], {}, /not a valid Docker tag/],
      ['a tag with a slash', ['--pull', '--image-tag', 'a/b'], {}, /not a valid Docker tag/],
      [
        'a tag with a newline',
        ['--pull', '--image-tag', 'a\nMAGNET_X=1'],
        {},
        /not a valid Docker tag/,
      ],
      [
        'a tag with a command substitution',
        ['--pull', '--image-tag', '$(id)'],
        {},
        /not a valid Docker tag/,
      ],
      ['a tag starting with a dash', ['--pull', '--image-tag', '-x'], {}, /not a valid Docker tag/],
      ['--image-tag without --pull', ['--image-tag', 'v1'], {}, /only goes with --pull/],
      ['--image-tag without a value', ['--pull', '--image-tag'], {}, /--image-tag needs a value/],
    ])
      test(name, () => {
        const h = harness();
        const r = h.run([...base, ...args], env);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, message);
        assert.equal(h.hasEnv(), false);
        assert.equal(h.calls().filter((c) => /\[(pull|build|up)\]/.test(c)).length, 0);
      });
  });

  test('a 40-hex tag that is not the commit of the checkout is refused, before any pull', () => {
    const h = harness();
    const git = (...a) => spawnSync('git', ['-C', h.dir, ...a], { encoding: 'utf8' });
    assert.equal(git('init', '-q').status, 0);
    assert.equal(
      git(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'x',
      ).status,
      0,
    );
    const r = h.run([...base, '--pull', '--image-tag', 'b'.repeat(40)]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /is not the commit of this checkout/);
    assert.equal(pulls(h).length, 0);
    assert.equal(h.hasEnv(), false);
    const head = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(h.run([...base, '--pull', '--image-tag', head]).status, 0);
  });

  test('a pull that fails (private image, not logged in) stops with a clear message and writes nothing', () => {
    const h = harness();
    const r = h.run([...base, '--pull', '--image-tag', TAG], { FAKE_DOCKER_PULL_FAIL: 'all' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not pull ghcr\.io\/scd-24\/magnet-[a-z-]+:a{40}/);
    assert.match(r.stderr, /docker login ghcr\.io/);
    assert.match(r.stderr, /leave out --pull/);
    assert.match(r.stderr, /Nothing was written/);
    assert.equal(h.hasEnv(), false);
    assert.equal(pulls(h).length, 1, 'stops at the first failure');
    assert.equal(composeCalls(h, 'up').length, 0);
    assert.equal(composeCalls(h, 'build').length, 0);
  });

  test('one image that cannot be pulled out of many also stops the install', () => {
    const h = harness();
    const r = h.run([...base, '--pull', '--image-tag', TAG], {
      FAKE_DOCKER_PULL_FAIL: 'magnet-task-scheduler',
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not pull ghcr\.io\/scd-24\/magnet-task-scheduler/);
    assert.equal(h.hasEnv(), false);
    assert.equal(composeCalls(h, 'up').length, 0);
  });

  test('--render-only with --pull validates the tag and writes it, but pulls nothing', () => {
    const h = harness();
    const r = h.run(['--render-only', '--domain', DOMAIN, '--pull', '--image-tag', 'v1']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pulls(h).length, 0);
    assert.match(h.envText(), /^MAGNET_IMAGE_TAG=v1$/m);
    const bad = harness().run([
      '--render-only',
      '--domain',
      DOMAIN,
      '--pull',
      '--image-tag',
      'dev',
    ]);
    assert.notEqual(bad.status, 0);
  });

  test('the tag written to .env passes --verify, and a .env made without --pull has none', () => {
    const h = harness();
    assert.equal(
      h.run(['--render-only', '--domain', DOMAIN, '--pull', '--image-tag', 'v1']).status,
      0,
    );
    assert.equal(h.run(['--verify', '--domain', DOMAIN]).status, 0);
  });

  test('--help documents --pull and --image-tag and stops before the step list', () => {
    const r = harness().run(['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /--pull --image-tag TAG/);
    assert.doesNotMatch(r.stdout, /What it does/);
  });

  test('every image the pull list names exists in the Compose file as a Magnet image, and web-app is excluded', () => {
    const text = readFileSync(join(root, 'deploy/compose/services.generated.yml'), 'utf8');
    const all = new Set(
      [...text.matchAll(/ghcr\.io\/scd-24\/magnet-([a-z-]+):/g)].map((m) => m[1]),
    );
    assert.ok(all.has('web-app'));
    const h = harness();
    h.run([...base, '--pull', '--image-tag', TAG]);
    const pulled = new Set(pulls(h).map((c) => c.match(/magnet-([a-z-]+):/)[1]));
    assert.deepEqual([...all].filter((n) => n !== 'web-app').sort(), [...pulled].sort());
  });
});
