import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// deploy/install.sh local (one-machine install with a preflight). The REAL scripts (install.sh, env-gen.sh,
// status.sh) run in a scratch copy of the repository with a fake `docker`, `ss` and `uname` first on PATH. The fakes
// answer the preflight questions from environment variables and record every docker call. What is proven: which
// problems the preflight reports and that it writes and starts nothing when there is one, which Compose command a
// local install runs, and that an upgrade only adds keys. Not proven: that Docker, Compose, KVM or the real stack
// behave that way.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const FAKE_DOCKER = `#!/bin/sh
{ printf 'CALL'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; } >>"$FAKE_DOCKER_LOG"
case "$1" in
  info) [ "$FAKE_DOCKER_INFO_FAIL" != 1 ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }; exit 0 ;;
  volume) [ "$2" != ls ] || { [ ! -f "$FAKE_DOCKER_VOLUME_FILE" ] || cat "$FAKE_DOCKER_VOLUME_FILE"; }; exit 0 ;;
  pull)
    case "$FAKE_DOCKER_PULL_FAIL" in
      "") exit 0 ;;
      all) echo "Error response from daemon: manifest unknown" >&2; exit 1 ;;
      *) case "$*" in *"$FAKE_DOCKER_PULL_FAIL"*) echo "Error response from daemon: denied" >&2; exit 1 ;; esac; exit 0 ;;
    esac ;;
  compose)
    shift
    case "$1" in
      version)
        [ "$FAKE_COMPOSE_MISSING" != 1 ] || exit 1
        if [ "$2" = --short ]; then echo "\${FAKE_COMPOSE_VERSION:-2.29.1}"; fi
        exit 0 ;;
    esac
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --env-file | -f) shift 2 ;;
        *) break ;;
      esac
    done
    case "$1 $2" in
      "ps -q") [ "$FAKE_STACK_RUNNING" != 1 ] || echo abc123; exit 0 ;;
      "config --services") printf 'postgres\\nmigrate\\n'; exit 0 ;;
      "ps -a") printf 'postgres|running|healthy|0\\nmigrate|exited||0\\n'; exit 0 ;;
    esac
    # tls-init reading the policy-guard root public key (the agent VM image build): 64 hex characters.
    case "$1 $*" in "run "*openssl*) echo 00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff; exit 0 ;; esac
    [ "$FAKE_UP_FAIL" != 1 ] || { [ "$1" != up ] || { echo "up failed" >&2; exit 1; }; }
    exit 0 ;;
esac
exit 0
`;

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** Tools install.sh, env-gen.sh and status.sh call, linked into a bin dir when docker must be "not installed". */
const TOOLS = [
  'bash',
  'sh',
  'awk',
  'sed',
  'grep',
  'cat',
  'tr',
  'cut',
  'sort',
  'uniq',
  'tail',
  'head',
  'od',
  'base64',
  'mktemp',
  'chmod',
  'mv',
  'df',
  'dirname',
  'basename',
  'date',
  'ls',
  'rm',
  'stat',
  'wc',
  'sleep',
  'env',
  'readlink',
  'getent',
  'id',
  // the agent VM image build's host tools (install.sh checks them when it must build the image)
  'curl',
  'tar',
  'sha256sum',
  'md5sum',
  'truncate',
];

// Stands in for scripts/agent-vm-image.sh: records what it was given and writes the two files of an image.
const FAKE_VM_IMAGE_SCRIPT = `#!/usr/bin/env bash
set -eu
printf 'KEYSET_ROOT_PUBKEY=%s OUT=%s VM_IMAGE_VERSION=%s ALLOW_OVERWRITE=%s\\n' "$KEYSET_ROOT_PUBKEY" "$OUT" "$VM_IMAGE_VERSION" "\${ALLOW_OVERWRITE:-}" >>"$FAKE_VM_IMAGE_LOG"
[ "\${FAKE_VM_IMAGE_FAIL:-}" != 1 ] || { echo "missing required tool: something" >&2; exit 2; }
mkdir -p "$OUT/$VM_IMAGE_VERSION"
: >"$OUT/$VM_IMAGE_VERSION/rootfs.ext4"
: >"$OUT/$VM_IMAGE_VERSION/vmlinux"
`;

function tool(name) {
  const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return r.stdout.trim();
}

/**
 * A scratch repository with the scripts, the fakes and a passing machine: Linux x86-64, a readable fake KVM device,
 * a VM image, no busy ports. Options change what the machine looks like.
 */
function harness({ docker = true, ss = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-local-'));
  tmpDirs.push(dir);
  mkdirSync(join(dir, 'deploy/compose'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  for (const f of [
    'deploy/install.sh',
    'deploy/env-gen.sh',
    'deploy/status.sh',
    'deploy/compose/services.generated.yml',
    'deploy/compose/production.env',
  ])
    cpSync(join(root, f), join(dir, f));
  const exe = (name, text) => {
    writeFileSync(join(dir, 'bin', name), text);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  if (docker) exe('docker', FAKE_DOCKER);
  if (ss)
    exe(
      'ss',
      '#!/bin/sh\necho "State Recv-Q Send-Q Local-Address:Port Peer-Address:Port Process"\n[ ! -f "$FAKE_SS_FILE" ] || while read -r a; do echo "LISTEN 0 4096 $a 0.0.0.0:*"; done <"$FAKE_SS_FILE"\n',
    );
  exe(
    'uname',
    '#!/bin/sh\ncase "$1" in -s) echo "${FAKE_UNAME_S:-Linux}" ;; -m) echo "${FAKE_UNAME_M:-x86_64}" ;; *) echo Linux ;; esac\n',
  );
  for (const t of TOOLS) {
    const p = tool(t);
    if (p && !existsSync(join(dir, 'bin', t))) symlinkSync(p, join(dir, 'bin', t));
  }
  const kvm = join(dir, 'kvm');
  writeFileSync(kvm, '');
  mkdirSync(join(dir, '.agent-vm-image/dev'), { recursive: true });
  writeFileSync(join(dir, '.agent-vm-image/dev/rootfs.ext4'), '');
  writeFileSync(join(dir, '.agent-vm-image/dev/vmlinux'), '');
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts/agent-vm-image.sh'), FAKE_VM_IMAGE_SCRIPT);
  // The image build's host tools that a CI runner may lack; the rest (curl, tar, ...) come from the real PATH.
  exe('fakeroot', '#!/bin/sh\n[ "$1" != -- ] || shift\nexec "$@"\n');
  exe('mkfs.ext4', '#!/bin/sh\nexit 0\n');
  const dockerLog = join(dir, 'docker.log');
  const volumeFile = join(dir, 'docker.volumes');
  const ssFile = join(dir, 'ss.ports');
  const vmImageLog = join(dir, 'vm-image.log');
  for (const f of [dockerLog, volumeFile, ssFile, vmImageLog]) writeFileSync(f, '');
  const baseEnv = {
    PATH: docker && ss ? `${join(dir, 'bin')}:${process.env.PATH}` : join(dir, 'bin'),
    HOME: dir,
    MAGNET_MIN_DISK_GIB: '0',
    MAGNET_MIN_MEM_MIB: '0',
    MAGNET_KVM_DEVICE: kvm,
    FAKE_DOCKER_LOG: dockerLog,
    FAKE_DOCKER_VOLUME_FILE: volumeFile,
    FAKE_SS_FILE: ssFile,
    FAKE_VM_IMAGE_LOG: vmImageLog,
  };
  return {
    dir,
    kvm,
    /** The Compose project of the scratch checkout, named the way Compose and install.sh name it. */
    project: dir
      .split('/')
      .pop()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, ''),
    vmImageLog: () => readFileSync(vmImageLog, 'utf8'),
    shell: (cmd) => spawnSync('sh', ['-c', cmd], { encoding: 'utf8', cwd: dir, env: baseEnv }),
    /** Run with only the scratch bin dir on PATH (the linked TOOLS and the fakes), so host tools look missing. */
    binOnlyPath: join(dir, 'bin'),
    run: (args = [], extraEnv = {}) =>
      spawnSync('bash', [join(dir, 'deploy/install.sh'), 'local', ...args], {
        encoding: 'utf8',
        env: { ...baseEnv, ...extraEnv },
        cwd: dir,
      }),
    runStatus: (args = [], extraEnv = {}) =>
      spawnSync('bash', [join(dir, 'deploy/status.sh'), ...args], {
        encoding: 'utf8',
        env: { ...baseEnv, ...extraEnv },
        cwd: dir,
      }),
    calls: () =>
      readFileSync(dockerLog, 'utf8')
        .split(/\nCALL/)
        .filter(Boolean),
    callText: () => readFileSync(dockerLog, 'utf8'),
    started: () => /\[compose\].*\[(up|build)\]/.test(readFileSync(dockerLog, 'utf8')),
    env: () => readFileSync(join(dir, '.env'), 'utf8'),
    hasEnv: () => existsSync(join(dir, '.env')),
    setPorts: (lines) => writeFileSync(ssFile, `${lines.join('\n')}\n`),
    setVolumes: (names) => writeFileSync(volumeFile, names.map((n) => `${n}\n`).join('')),
    /** Makes the scratch repository a git checkout with one commit (and an optional tag); returns the commit. */
    gitCheckout: (tag) => {
      const git = (...a) =>
        spawnSync(
          'git',
          [
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@example.com',
            '-c',
            'commit.gpgsign=false',
            ...a,
          ],
          { cwd: dir, encoding: 'utf8' },
        );
      git('init', '-q');
      git('add', 'deploy');
      git('commit', '-q', '-m', 'x');
      if (tag) git('tag', tag);
      return git('rev-parse', 'HEAD').stdout.trim();
    },
    removeImage: () => rmSync(join(dir, '.agent-vm-image'), { recursive: true, force: true }),
  };
}

const envMap = (text) =>
  new Map(
    text
      .split('\n')
      .filter((l) => /^[A-Z_0-9]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );

/** A failed preflight: exit 1, a numbered list on stderr, nothing written, nothing started. */
function assertRefused(h, r, ...patterns) {
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /preflight found \d+ problem/);
  assert.match(r.stderr, /nothing was written and nothing was started/);
  for (const p of patterns) assert.match(r.stderr, p);
  assert.equal(h.hasEnv(), false, 'a .env was written');
  assert.equal(h.started(), false, 'the stack was started');
}

describe('install.sh local: a machine that passes', () => {
  test('--no-kvm: writes .env, starts the stack without the proxy overlay, waits, says where to go', () => {
    const h = harness();
    const r = h.run(['--no-kvm']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /preflight: ok/);
    assert.match(r.stdout, /http:\/\/localhost:5173\//);
    const m = envMap(h.env());
    assert.equal(m.get('VM_DRIVER'), 'fake');
    assert.equal(m.get('COMPUTER_VMS_AVAILABLE'), 'false');
    assert.equal(m.get('WEB_ORIGIN'), 'http://localhost:5173');
    const up = h.calls().find((c) => /\[up\]/.test(c));
    assert.ok(up, 'no compose up');
    assert.match(
      up,
      /\[compose\] \[--env-file\] \[\.env\] \[--env-file\] \[deploy\/compose\/production\.env\] \[-f\] \[docker-compose\.yml\] \[up\] \[-d\] \[--build\]/,
    );
    assert.doesNotMatch(h.callText(), /proxy\.yml/, 'the proxy overlay is for domain installs');
    assert.match(h.callText(), /\[config\] \[--services\]/, 'the health wait ran');
  });

  test('with KVM and an image: no VM_DRIVER override, the stack starts', () => {
    const h = harness();
    const r = h.run();
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.ok(!envMap(h.env()).has('VM_DRIVER'));
    assert.ok(h.started());
  });

  test('ARM with --no-kvm passes; aarch64 and arm64 are both accepted', () => {
    for (const arch of ['aarch64', 'arm64']) {
      const h = harness();
      const r = h.run(['--no-kvm'], { FAKE_UNAME_M: arch });
      assert.equal(r.status, 0, `${arch}: ${r.stderr}`);
    }
  });

  test('amd64 is accepted as x86-64', () => {
    assert.equal(harness().run(['--no-kvm'], { FAKE_UNAME_M: 'amd64' }).status, 0);
  });

  test('--no-wait does not run the health check; --no-start writes .env and starts nothing', () => {
    const a = harness();
    assert.equal(a.run(['--no-kvm', '--no-wait']).status, 0);
    assert.doesNotMatch(a.callText(), /\[config\] \[--services\]/);
    const b = harness();
    const r = b.run(['--no-kvm', '--no-start']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(b.hasEnv());
    assert.equal(b.started(), false);
  });

  test('--preflight-only checks and writes nothing', () => {
    const h = harness();
    const r = h.run(['--no-kvm', '--preflight-only']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /preflight: ok/);
    assert.equal(h.hasEnv(), false);
    assert.equal(h.started(), false);
  });

  test('no secret reaches the output', () => {
    const h = harness();
    const r = h.run(['--no-kvm']);
    for (const [k, v] of envMap(h.env())) {
      if (/PASSWORD$|_TOKEN$|_SECRET$|PAYLOAD_KEY$/.test(k) && v.length > 8)
        assert.ok(!(r.stdout + r.stderr).includes(v), k);
    }
  });
});

describe('install.sh local: the preflight', () => {
  test('lists every problem at once and writes and starts nothing', () => {
    const h = harness({ docker: false });
    rmSync(h.kvm);
    h.removeImage();
    const r = h.run([], { FAKE_UNAME_S: 'Darwin', FAKE_UNAME_M: 'riscv64' });
    assertRefused(h, r, /runs 'Darwin'/, /riscv64/, /docker is not installed/, /KVM|kvm/);
    assert.match(r.stderr, /4 problem/);
  });

  test('docker not installed: names Docker Engine and says to run again', () => {
    const h = harness({ docker: false });
    assertRefused(
      h,
      h.run(['--no-kvm']),
      /docker is not installed.*docs\.docker\.com\/engine\/install/,
    );
  });

  test('docker daemon unreachable: says to start it and to join the docker group', () => {
    const h = harness();
    assertRefused(
      h,
      h.run(['--no-kvm'], { FAKE_DOCKER_INFO_FAIL: '1' }),
      /cannot use it.*systemctl start docker.*usermod -aG docker/,
    );
  });

  test('Compose plugin missing', () => {
    const h = harness();
    assertRefused(
      h,
      h.run(['--no-kvm'], { FAKE_COMPOSE_MISSING: '1' }),
      /Compose v2 plugin is missing/,
    );
  });

  test('Compose older than 2.20 is refused; 2.20, newer, desktop builds and an unreadable version pass', () => {
    assertRefused(
      harness(),
      (() => {
        const h = harness();
        return Object.assign(h, { r: h.run(['--no-kvm'], { FAKE_COMPOSE_VERSION: '2.19.5' }) }).r;
      })(),
      /Compose 2\.19\.5 is too old/,
    );
    for (const v of ['2.20.0', '2.29.1', 'v2.40.3-desktop.1', '3.0.0', 'weird']) {
      const h = harness();
      const r = h.run(['--no-kvm'], { FAKE_COMPOSE_VERSION: v });
      assert.equal(r.status, 0, `${v}: ${r.stderr}`);
    }
    const old = harness();
    assert.match(old.run(['--no-kvm'], { FAKE_COMPOSE_VERSION: '1.29.2' }).stderr, /too old/);
  });

  test('no /dev/kvm: says why and offers --no-kvm; --no-kvm skips the check', () => {
    const h = harness();
    rmSync(h.kvm);
    assertRefused(h, h.run(), /is missing: agent computers are real VMs and need KVM.*--no-kvm/);
    const ok = harness();
    rmSync(ok.kvm);
    assert.equal(ok.run(['--no-kvm']).status, 0);
  });

  test(
    'a KVM device this user cannot open names the kvm group',
    { skip: process.getuid?.() === 0 ? 'root can open any device' : false },
    () => {
      const h = harness();
      chmodSync(h.kvm, 0o000);
      assertRefused(h, h.run(), /cannot read and write .*kvm group/);
    },
  );

  test('no VM image on a clean checkout: .env is written first, then the image is built, then the stack starts', () => {
    const h = harness();
    h.removeImage();
    const r = h.run();
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /agent VM image: none at .*\.agent-vm-image\/dev yet; it is built/);
    assert.match(r.stdout, /agent VM image: built at .*\.agent-vm-image\/dev/);
    assert.ok(existsSync(join(h.dir, '.agent-vm-image/dev/rootfs.ext4')));
    // The build got the key tls-init printed, the checkout's image dir and version dev.
    assert.match(
      h.vmImageLog(),
      new RegExp(
        `^KEYSET_ROOT_PUBKEY=0011[0-9a-f]{60} OUT=${h.dir}/\\.agent-vm-image VM_IMAGE_VERSION=dev ALLOW_OVERWRITE=1$`,
        'm',
      ),
    );
    // Order: tls-init runs after .env exists (Compose reads every variable), and before `up`.
    const calls = h.calls();
    const tls = calls.findIndex((c) => /\[run\] \[--rm\] \[tls-init\]/.test(c));
    const up = calls.findIndex((c) => /\[up\]/.test(c));
    assert.ok(tls >= 0 && up > tls, calls.join('\n'));
    assert.match(calls[tls], /\[--env-file\] \[\.env\]/);
    // A second run finds the image and builds nothing.
    writeFileSync(join(h.dir, 'vm-image.log'), '');
    const again = h.run();
    assert.equal(again.status, 0, again.stderr);
    assert.equal(h.vmImageLog(), '');
    assert.doesNotMatch(again.stdout, /agent VM image: none/);
  });

  test('no VM image: --no-kvm builds none; --preflight-only and --no-start build none', () => {
    const h = harness();
    h.removeImage();
    assert.equal(h.run(['--no-kvm']).status, 0);
    assert.equal(h.vmImageLog(), '');
    const p = harness();
    p.removeImage();
    const r = p.run(['--preflight-only']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /it is built from this checkout after \.env is written/);
    assert.equal(p.vmImageLog(), '');
    assert.equal(p.run(['--no-start']).status, 0);
    assert.equal(p.vmImageLog(), '');
    assert.equal(existsSync(join(p.dir, '.agent-vm-image')), false);
  });

  test('no VM image and the build tools missing: refused before anything is written, names fakeroot and e2fsprogs', () => {
    const h = harness();
    h.removeImage();
    rmSync(join(h.dir, 'bin/fakeroot'));
    rmSync(join(h.dir, 'bin/curl'), { force: true });
    // Only the scratch bin on PATH, so the host's own fakeroot and curl do not count. (mkfs.ext4 is also found
    // at /usr/sbin and /sbin, which are not on a user's PATH on Debian, so it cannot be hidden here.)
    const r = h.run([], { PATH: h.binOnlyPath });
    assert.equal(r.status, 1, r.stderr);
    assert.match(
      r.stderr,
      /no agent VM image at .*\.agent-vm-image\/dev yet, and this install builds one/,
    );
    assert.match(r.stderr, /which are missing: curl fakeroot\./);
    assert.match(r.stderr, /apt install fakeroot e2fsprogs curl/);
    assert.match(r.stderr, /dnf install fakeroot e2fsprogs curl/);
    assert.match(r.stderr, /--no-kvm/);
    assert.equal(h.hasEnv(), false);
    assert.equal(h.started(), false);
  });

  test('a failed VM image build stops before the stack starts and says .env is kept', () => {
    const h = harness();
    h.removeImage();
    const r = h.run([], { FAKE_VM_IMAGE_FAIL: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /agent VM image build failed .*\.env is written.*--no-kvm/);
    assert.equal(h.hasEnv(), true);
    assert.equal(h.started(), false);
  });

  test('an image under AGENT_VM_IMAGE_DIR and VM_IMAGE_VERSION counts; half an image is rebuilt', () => {
    const custom = harness();
    custom.removeImage();
    mkdirSync(join(custom.dir, 'imgs/v7'), { recursive: true });
    writeFileSync(join(custom.dir, 'imgs/v7/rootfs.ext4'), '');
    writeFileSync(join(custom.dir, 'imgs/v7/vmlinux'), '');
    const r = custom.run([], {
      AGENT_VM_IMAGE_DIR: join(custom.dir, 'imgs'),
      VM_IMAGE_VERSION: 'v7',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(custom.vmImageLog(), '');
    const half = harness();
    rmSync(join(half.dir, '.agent-vm-image/dev/vmlinux'));
    const h2 = half.run();
    assert.equal(h2.status, 0, h2.stderr);
    assert.match(half.vmImageLog(), /VM_IMAGE_VERSION=dev/);
    assert.ok(existsSync(join(half.dir, '.agent-vm-image/dev/vmlinux')));
  });

  test('a root-owned (unwritable) .agent-vm-image is a preflight problem with the chown command', () => {
    const h = harness();
    h.removeImage();
    mkdirSync(join(h.dir, '.agent-vm-image'), { mode: 0o555 });
    const r = h.run();
    if (spawnSync('id', ['-u'], { encoding: 'utf8' }).stdout.trim() === '0') return; // root writes anyway
    assertRefused(h, r, /\.agent-vm-image is not writable by this user.*sudo chown -R/);
  });

  test('ARM with KVM wanted: says the image is x86-64 only and offers --no-kvm', () => {
    const h = harness();
    assertRefused(h, h.run([], { FAKE_UNAME_M: 'aarch64' }), /ARM machine.*x86-64 only.*--no-kvm/);
  });

  test('ARM without an agent VM image: refused before the image is built, says agent computers need x86_64 with KVM', () => {
    for (const arch of ['aarch64', 'arm64']) {
      const h = harness();
      h.removeImage();
      const r = h.run([], { FAKE_UNAME_M: arch });
      assertRefused(h, r, new RegExp(`'${arch}'.*need an x86_64 host with KVM.*--no-kvm`));
      assert.equal(h.vmImageLog(), '', `${arch}: the agent VM image build ran`);
      assert.doesNotMatch(h.callText(), /tls-init/, `${arch}: tls-init ran`);
      assert.equal(
        existsSync(join(h.dir, '.agent-vm-image')),
        false,
        `${arch}: an image dir was made`,
      );
    }
  });

  test('ARM with --no-kvm and no agent VM image: installs without building the image', () => {
    const h = harness();
    h.removeImage();
    const r = h.run(['--no-kvm'], { FAKE_UNAME_M: 'aarch64' });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.equal(h.vmImageLog(), '', 'the agent VM image build ran');
    assert.doesNotMatch(r.stdout, /building the agent VM image/);
    assert.equal(envMap(h.env()).get('VM_DRIVER'), 'fake');
    assert.ok(h.started());
  });

  test('an uppercase COMPOSE_PROJECT_NAME is refused before anything is written, not lowercased', () => {
    const h = harness();
    const r = h.run(['--no-kvm'], { COMPOSE_PROJECT_NAME: 'Mine' });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(
      r.stderr,
      /COMPOSE_PROJECT_NAME 'Mine' \(from the environment\) is not a valid Compose project name.*lowercase.*use 'mine'/,
    );
    assert.equal(h.hasEnv(), false, 'a .env was written');
    assert.equal(h.started(), false, 'the stack was started');
    assert.equal(h.callText(), '', 'docker was called');
  });

  test('an uppercase COMPOSE_PROJECT_NAME in .env is refused too, and .env is left as it was', () => {
    const h = harness();
    assert.equal(h.run(['--no-kvm']).status, 0);
    writeFileSync(join(h.dir, '.env'), `${h.env()}COMPOSE_PROJECT_NAME=MyMagnet\n`);
    const before = h.env();
    const r = h.run(['--no-kvm']);
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(
      r.stderr,
      /COMPOSE_PROJECT_NAME 'MyMagnet' \(from .*\.env\) is not a valid Compose project name/,
    );
    assert.equal(h.env(), before);
  });

  test('a lowercase COMPOSE_PROJECT_NAME with digits, - and _ is accepted', () => {
    const h = harness();
    const r = h.run(['--no-kvm'], { COMPOSE_PROJECT_NAME: 'magnet_2-dev' });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  });

  test('an architecture that is neither x86-64 nor ARM is refused even with --no-kvm', () => {
    const h = harness();
    assertRefused(
      h,
      h.run(['--no-kvm'], { FAKE_UNAME_M: 'riscv64' }),
      /riscv64.*only x86-64 and ARM/,
    );
    const m = harness();
    assertRefused(m, m.run(['--no-kvm'], { FAKE_UNAME_S: 'Darwin' }), /runs 'Darwin'.*Linux/);
  });

  test('busy ports are listed by number, in every ss format; a port the stack does not use is ignored', () => {
    const h = harness();
    h.setPorts([
      '127.0.0.1:5173',
      '*:8080',
      '[::]:4000',
      '0.0.0.0:5432',
      '0.0.0.0:80',
      '0.0.0.0:3000',
    ]);
    const r = h.run(['--no-kvm']);
    assertRefused(h, r, /ports are already in use on this machine: 4000 5173 5432 8080\./);
    assert.doesNotMatch(r.stderr, /\b(80|3000)\b.*stop what uses/);
    const ok = harness();
    ok.setPorts(['0.0.0.0:80', '0.0.0.0:443', '0.0.0.0:3000', '127.0.0.1:15173']);
    assert.equal(ok.run(['--no-kvm']).status, 0);
  });

  test('ss missing: the port check cannot run, so it is a problem, not a silent pass', () => {
    const h = harness({ ss: false });
    // ss is absent and PATH holds only the linked tools; docker is also absent then, so add it back
    writeFileSync(join(h.dir, 'bin/docker'), FAKE_DOCKER);
    chmodSync(join(h.dir, 'bin/docker'), 0o755);
    assertRefused(h, h.run(['--no-kvm']), /ss \(the iproute2 package\) is not installed/);
  });

  test('old Magnet volumes of this checkout without an .env: refused, with the volume names', () => {
    const h = harness();
    const p = h.project;
    h.setVolumes([`${p}_postgres18-data`, `${p}_vault-init-data`]);
    assertRefused(
      h,
      h.run(['--no-kvm']),
      new RegExp(
        `already has Magnet data in Docker volumes: ${p}_postgres18-data ${p}_vault-init-data\\.`,
      ),
    );
    // COMPOSE_PROJECT_NAME names the project, as it does for Compose.
    const named = harness();
    named.setVolumes(['mine_postgres18-data', 'mine_minio-data']);
    assertRefused(
      named,
      named.run(['--no-kvm'], { COMPOSE_PROJECT_NAME: 'mine' }),
      /Docker volumes: mine_postgres18-data mine_minio-data\./,
    );
  });

  test('volumes of another Compose project (same volume names) do not stop a local install', () => {
    const h = harness();
    h.setVolumes([
      'a2-integ_postgres18-data',
      'a2-integ_minio-data',
      'a2-integ_vault-init-data',
      `x${h.project}_postgres18-data`,
    ]);
    const r = h.run(['--no-kvm']);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /already has Magnet data/);
  });

  test('with an .env and a running stack of this checkout the ports are not a clash (an upgrade)', () => {
    const h = harness();
    assert.equal(h.run(['--no-kvm']).status, 0);
    h.setPorts(['127.0.0.1:5173', '127.0.0.1:8080']);
    h.setVolumes(['p_postgres18-data', 'p_vault-init-data']);
    const r = h.run(['--no-kvm'], { FAKE_STACK_RUNNING: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /already running: skipping the port check/);
  });

  test('with an .env but no running stack the ports are checked again', () => {
    const h = harness();
    assert.equal(h.run(['--no-kvm']).status, 0);
    h.setPorts(['127.0.0.1:5173']);
    const r = h.run(['--no-kvm']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /in use on this machine: 5173/);
  });

  test('disk and memory minimums are reported with the numbers', () => {
    const h = harness();
    const r = h.run(['--no-kvm'], {
      MAGNET_MIN_DISK_GIB: '99999999',
      MAGNET_MIN_MEM_MIB: '99999999',
    });
    assertRefused(h, r, /GiB free in .*need 99999999/, /MiB of memory, need 99999999/);
  });
});

describe('install.sh local: options and upgrades', () => {
  test('a domain install in this checkout is refused unchanged', () => {
    const h = harness();
    const text = 'MAGNET_DOMAIN=magnet.example.com\nPOSTGRES_PASSWORD=keep\n';
    writeFileSync(join(h.dir, '.env'), text, { mode: 0o600 });
    const r = h.run(['--no-kvm']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is a domain install/);
    assert.equal(h.env(), text);
    assert.equal(h.started(), false);
  });

  test('a second run is an upgrade: no value changes, only missing keys are added, the stack is started again', () => {
    const h = harness();
    assert.equal(h.run(['--no-kvm']).status, 0);
    const before = h.env();
    const stripped = before
      .split('\n')
      .filter(
        (l) =>
          !l.startsWith('TASK_SCHEDULER_DB_PASSWORD=') && !l.startsWith('VITE_PLATFORM_WS_URL='),
      )
      .join('\n');
    writeFileSync(join(h.dir, '.env'), stripped, { mode: 0o600 });
    const r = h.run(['--no-kvm'], { FAKE_STACK_RUNNING: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /added to .*TASK_SCHEDULER_DB_PASSWORD/);
    const after = envMap(h.env());
    const old = envMap(stripped);
    for (const [k, v] of old) assert.equal(after.get(k), v, `${k} changed`);
    assert.ok(after.get('TASK_SCHEDULER_DB_PASSWORD'));
    assert.equal(after.get('VITE_PLATFORM_WS_URL'), 'ws://localhost:4000');
    assert.equal(h.calls().filter((c) => /\[up\]/.test(c)).length, 2);
  });

  test('agent size: a re-run keeps the .env values, a flag overrides one, --preflight-only only checks', () => {
    const h = harness();
    const host = { MAGNET_HOST_CPUS: '16' };
    let r = h.run(
      ['--agent-mem-mib', '4096', '--agent-vcpus', '6', '--agent-max-mem-mib', '8192'],
      host,
    );
    assert.equal(r.status, 0, r.stderr);
    let e = envMap(h.env());
    assert.equal(e.get('FIRECRACKER_MEM_MIB'), '4096');
    assert.equal(e.get('FIRECRACKER_VCPUS'), '6');
    assert.equal(e.get('FIRECRACKER_MAX_MEM_MIB'), '8192');
    assert.match(r.stdout, /Agent computers: new ones get 4096 MiB of memory, 6 vCPUs/);
    r = h.run([], { ...host, FAKE_STACK_RUNNING: '1' });
    assert.equal(r.status, 0, r.stderr);
    e = envMap(h.env());
    assert.equal(e.get('FIRECRACKER_MEM_MIB'), '4096');
    assert.equal(e.get('FIRECRACKER_VCPUS'), '6');
    assert.equal(h.env().match(/^FIRECRACKER_VCPUS=/gm).length, 1, 'a key was written twice');
    r = h.run(['--agent-vcpus=3'], { ...host, FAKE_STACK_RUNNING: '1' });
    assert.equal(r.status, 0, r.stderr);
    e = envMap(h.env());
    assert.equal(e.get('FIRECRACKER_VCPUS'), '3');
    assert.equal(e.get('FIRECRACKER_MEM_MIB'), '4096');
    assert.equal(h.env().match(/^FIRECRACKER_VCPUS=/gm).length, 1);
    const before = h.env();
    r = h.run(['--preflight-only', '--agent-vcpus', '5'], { ...host, FAKE_STACK_RUNNING: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /5 vCPUs/);
    assert.equal(h.env(), before, '--preflight-only wrote .env');
    r = h.run(['--preflight-only', '--agent-vcpus', '17'], { ...host, FAKE_STACK_RUNNING: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--agent-vcpus must be a whole number from 1 to 16/);
  });

  test('agent size: a fresh install whose .env was written by env-gen.sh first gets the default 2 vCPUs', () => {
    const h = harness();
    // The workaround of the first real install: env-gen.sh by hand, then the installer. No volumes yet.
    const gen = h.shell('bash deploy/env-gen.sh --mode local');
    assert.equal(gen.status, 0, gen.stderr);
    assert.doesNotMatch(h.env(), /^FIRECRACKER_VCPUS=/m);
    // Volumes of another project are no evidence either.
    h.setVolumes(['a2-integ_postgres18-data']);
    const r = h.run(['--no-start'], { MAGNET_HOST_CPUS: '16' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(envMap(h.env()).get('FIRECRACKER_VCPUS'), '2');
    assert.match(r.stdout, /2 vCPUs/);
  });

  test('agent size: an install from before these settings (its .env and its database volume) keeps the 8 vCPUs it ran with (within the host cores)', () => {
    for (const [cpus, want] of [
      ['16', '8'],
      ['4', '4'],
    ]) {
      const h = harness();
      assert.equal(h.run(['--no-start'], { MAGNET_HOST_CPUS: cpus }).status, 0);
      h.setVolumes([`${h.project}_postgres18-data`, `${h.project}_vault-init-data`]);
      const old = h
        .env()
        .split('\n')
        .filter((l) => !l.startsWith('FIRECRACKER_') && !l.startsWith('# Agent computer size'))
        .join('\n');
      writeFileSync(join(h.dir, '.env'), old, { mode: 0o600 });
      const r = h.run(['--no-start'], { MAGNET_HOST_CPUS: cpus });
      assert.equal(r.status, 0, r.stderr);
      const e = envMap(h.env());
      assert.equal(e.get('FIRECRACKER_VCPUS'), want, `${cpus} cores`);
      assert.equal(e.get('FIRECRACKER_MEM_MIB'), '2048');
    }
  });

  test('agent size: a bad value already in .env is refused with nothing changed', () => {
    const h = harness();
    assert.equal(h.run(['--no-start']).status, 0);
    writeFileSync(join(h.dir, '.env'), `${h.env()}FIRECRACKER_MEM_MIB=lots\n`, { mode: 0o600 });
    const before = h.env();
    const r = h.run(['--no-start']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /FIRECRACKER_MEM_MIB in .*\.env must be a whole number/);
    assert.equal(h.env(), before);
  });

  test('a failed `up` is reported and leaves the .env in place', () => {
    const h = harness();
    const r = h.run(['--no-kvm'], { FAKE_UP_FAIL: '1' });
    assert.notEqual(r.status, 0);
    assert.ok(h.hasEnv());
  });

  test('--pull needs a pinned tag, pulls every image (web-app too), builds nothing, and records the tag', () => {
    const h = harness();
    const noTag = h.run(['--no-kvm', '--pull']);
    assert.equal(noTag.status, 1);
    assert.match(noTag.stderr, /--pull needs an image tag/);
    assert.equal(h.hasEnv(), false);
    const bad = harness().run(['--no-kvm', '--pull', '--image-tag', 'latest']);
    assert.match(bad.stderr, /not a pinned release/);
    const r = h.run(['--no-kvm', '--pull', '--image-tag', 'v1.2.3']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /images: the published images of tag v1\.2\.3 \(--pull\)/);
    assert.match(
      h.callText(),
      /\[pull\] \[--quiet\] \[ghcr\.io\/scd-24\/magnet-platform-api:v1\.2\.3\]/,
    );
    assert.match(
      h.callText(),
      /\[pull\] \[--quiet\] \[ghcr\.io\/scd-24\/magnet-web-app:v1\.2\.3\]/,
    );
    assert.doesNotMatch(h.callText(), /\[build\]/, 'the web-app is pulled, not built');
    assert.match(h.callText(), /\[up\] \[-d\]\n/);
    assert.doesNotMatch(h.callText(), /\[up\] \[-d\] \[--build\]/);
    assert.equal(envMap(h.env()).get('MAGNET_IMAGE_TAG'), 'v1.2.3');
  });

  test('--pull with an image that cannot be pulled stops with nothing written (no fallback)', () => {
    const h = harness();
    const r = h.run(['--no-kvm', '--pull', '--image-tag', 'v1.2.3'], {
      FAKE_DOCKER_PULL_FAIL: 'web-app',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /could not pull ghcr\.io\/scd-24\/magnet-web-app:v1\.2\.3/);
    assert.match(r.stderr, /--build/);
    assert.equal(h.hasEnv(), false);
    assert.equal(h.started(), false);
  });

  test('--pull and --build cannot be combined; --build never pulls and builds everything', () => {
    const both = harness().run(['--no-kvm', '--pull', '--image-tag', 'v1', '--build']);
    assert.equal(both.status, 1);
    assert.match(both.stderr, /--pull and --build cannot be combined/);
    const h = harness();
    h.gitCheckout('v1.2.3');
    const r = h.run(['--no-kvm', '--build']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /images: building every image from this checkout \(--build\)/);
    assert.doesNotMatch(h.callText(), /\[pull\]/);
    assert.match(h.callText(), /\[up\] \[-d\] \[--build\]/);
    assert.equal(envMap(h.env()).has('MAGNET_IMAGE_TAG'), false);
  });
});

describe('install.sh local: published images by default', () => {
  test('a checkout of a release tag pulls that tag, web-app included, and starts without --build', () => {
    const h = harness();
    h.gitCheckout('v1.4.0');
    const r = h.run(['--no-kvm']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /images: trying the published images of tag v1\.4\.0/);
    assert.match(
      h.callText(),
      /\[pull\] \[--quiet\] \[ghcr\.io\/scd-24\/magnet-web-app:v1\.4\.0\]/,
    );
    assert.match(
      h.callText(),
      /\[pull\] \[--quiet\] \[ghcr\.io\/scd-24\/magnet-migrator:v1\.4\.0\]/,
    );
    assert.doesNotMatch(h.callText(), /\[--build\]/);
    assert.match(r.stdout, /starting the stack with the published images/);
    assert.equal(envMap(h.env()).get('MAGNET_IMAGE_TAG'), 'v1.4.0');
  });

  test('an untagged commit uses sha-<commit>, and an rc tag wins over the sha', () => {
    const h = harness();
    const head = h.gitCheckout();
    const r = h.run(['--no-kvm']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.equal(envMap(h.env()).get('MAGNET_IMAGE_TAG'), `sha-${head}`);
    assert.match(h.callText(), new RegExp(`magnet-platform-api:sha-${head}\\]`));
    const h2 = harness();
    h2.gitCheckout('v2.0.0-rc.1');
    assert.equal(h2.run(['--no-kvm']).status, 0);
    assert.equal(envMap(h2.env()).get('MAGNET_IMAGE_TAG'), 'v2.0.0-rc.1');
  });

  test('when the images are not published (or private) it says so and builds from the checkout; no tag is written', () => {
    const h = harness();
    h.gitCheckout('v1.4.0');
    const r = h.run(['--no-kvm'], { FAKE_DOCKER_PULL_FAIL: 'all' });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /are not available/);
    assert.match(r.stdout, /Building every image from this checkout/);
    assert.match(r.stdout, /docker login ghcr\.io/);
    assert.match(h.callText(), /\[up\] \[-d\] \[--build\]/);
    assert.equal(envMap(h.env()).has('MAGNET_IMAGE_TAG'), false);
  });

  test('a failure half way through the pulls also falls back, and records no tag', () => {
    const h = harness();
    h.gitCheckout();
    const r = h.run(['--no-kvm'], { FAKE_DOCKER_PULL_FAIL: 'web-app' });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(h.callText(), /\[up\] \[-d\] \[--build\]/);
    assert.equal(envMap(h.env()).has('MAGNET_IMAGE_TAG'), false);
  });

  test('no git checkout (a tarball), or uncommitted changes: builds, and the preflight line says why', () => {
    const tarball = harness();
    const a = tarball.run(['--no-kvm']);
    assert.equal(a.status, 0, `${a.stdout}\n${a.stderr}`);
    assert.match(
      a.stdout,
      /images: building every image from this checkout: this is not a git checkout/,
    );
    assert.doesNotMatch(tarball.callText(), /\[pull\]/);
    const dirty = harness();
    dirty.gitCheckout('v1.4.0');
    writeFileSync(
      join(dirty.dir, 'deploy/install.sh'),
      `${readFileSync(join(dirty.dir, 'deploy/install.sh'), 'utf8')}\n# local edit\n`,
    );
    const b = dirty.run(['--no-kvm']);
    assert.equal(b.status, 0, `${b.stdout}\n${b.stderr}`);
    assert.match(b.stdout, /uncommitted changes/);
    assert.doesNotMatch(dirty.callText(), /\[pull\]/);
  });

  test('--preflight-only names the choice and pulls nothing', () => {
    const h = harness();
    h.gitCheckout('v1.4.0');
    const r = h.run(['--no-kvm', '--preflight-only']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /images: trying the published images of tag v1\.4\.0/);
    assert.doesNotMatch(h.callText(), /\[pull\]/);
    assert.equal(h.hasEnv(), false);
  });

  test('an upgrade to newer published images moves MAGNET_IMAGE_TAG and says so; other values stay', () => {
    const h = harness();
    h.gitCheckout('v1.4.0');
    assert.equal(h.run(['--no-kvm']).status, 0);
    const before = envMap(h.env());
    assert.equal(before.get('MAGNET_IMAGE_TAG'), 'v1.4.0');
    const git = (...a) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
        cwd: h.dir,
        encoding: 'utf8',
      });
    writeFileSync(join(h.dir, 'deploy/extra.txt'), 'x');
    git('add', 'deploy');
    git('commit', '-q', '-m', 'y');
    git('tag', 'v1.5.0');
    const r = h.run(['--no-kvm'], { FAKE_STACK_RUNNING: '1' });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /MAGNET_IMAGE_TAG in .*: v1\.4\.0 -> v1\.5\.0/);
    const after = envMap(h.env());
    assert.equal(after.get('MAGNET_IMAGE_TAG'), 'v1.5.0');
    for (const [k, v] of before)
      if (k !== 'MAGNET_IMAGE_TAG') assert.equal(after.get(k), v, `${k} changed`);
  });

  test('--pull with a tag that is a commit sha (or sha-<sha>) must be the commit of the checkout', () => {
    const h = harness();
    const head = h.gitCheckout();
    const wrong = h.run(['--no-kvm', '--pull', '--image-tag', `sha-${'b'.repeat(40)}`]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /is not the commit of this checkout/);
    const ok = harness();
    const head2 = ok.gitCheckout();
    const r = ok.run(['--no-kvm', '--pull', '--image-tag', `sha-${head2}`]);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.notEqual(head, '');
  });
});

describe('install.sh local: options and upgrades (more)', () => {
  test('--image-tag without --pull, an unknown option and both stop flags together are refused', () => {
    for (const args of [['--image-tag', 'v1'], ['--bogus'], ['--preflight-only', '--no-start']]) {
      const h = harness();
      const r = h.run(['--no-kvm', ...args]);
      assert.equal(r.status, 1, args.join(' '));
      assert.equal(h.hasEnv(), false);
    }
  });

  test('--help prints the usage', () => {
    const r = harness().run(['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /install\.sh local/);
  });
});

describe('status.sh --local', () => {
  test('uses the local Compose flags (no proxy overlay); --local with --light is refused', () => {
    const h = harness();
    assert.equal(h.run(['--no-kvm', '--no-wait']).status, 0);
    const r = h.runStatus(['--local']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const calls = h.callText();
    assert.match(calls, /\[-f\] \[docker-compose\.yml\] \[config\] \[--services\]/);
    assert.doesNotMatch(calls, /proxy\.yml/);
    const both = h.runStatus(['--local', '--light']);
    assert.equal(both.status, 2);
    assert.match(both.stderr, /cannot be combined/);
  });
});

describe('install.sh local: stays in step with the Compose files', () => {
  /** Host ports of the services that start by default (no profile) in a Compose file. */
  function hostPorts(rel) {
    const doc = parse(readFileSync(join(root, rel), 'utf8'));
    const out = [];
    for (const svc of Object.values(doc.services ?? {})) {
      if (svc.profiles?.length) continue;
      for (const p of svc.ports ?? []) {
        const parts = String(p).split(':');
        const host = parts[parts.length - 2];
        const m = /(\d+)\}?$/.exec(host);
        assert.ok(m, `cannot read a host port from ${p}`);
        out.push(Number(m[1]));
      }
    }
    return out;
  }

  test('LOCAL_PORTS is exactly the set of host ports the default stack publishes', () => {
    const published = new Set([
      ...hostPorts('docker-compose.yml'),
      ...hostPorts('deploy/compose/services.generated.yml'),
    ]);
    assert.ok(published.size > 20, `only ${published.size} ports found`);
    const listed = /^LOCAL_PORTS="([0-9 ]+)"$/m.exec(
      readFileSync(join(root, 'deploy/install.sh'), 'utf8'),
    );
    assert.ok(listed, 'LOCAL_PORTS not found in install.sh');
    assert.deepEqual(
      listed[1]
        .split(' ')
        .map(Number)
        .sort((a, b) => a - b),
      [...published].sort((a, b) => a - b),
    );
  });

  test('the local Compose flags are the domain flags minus the proxy overlay', () => {
    const text = readFileSync(join(root, 'deploy/install.sh'), 'utf8');
    assert.match(
      text,
      /^LOCAL_COMPOSE_FLAGS=\(--env-file \.env --env-file deploy\/compose\/production\.env -f docker-compose\.yml\)$/m,
    );
  });

  test('the scripts are executable and valid shell', () => {
    for (const f of ['deploy/install.sh', 'deploy/env-gen.sh', 'deploy/status.sh']) {
      assert.equal(spawnSync('bash', ['-n', join(root, f)]).status, 0, f);
      assert.ok(spawnSync('test', ['-x', join(root, f)]).status === 0, `${f} is not executable`);
    }
  });
});
