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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const STAMP = '20260101T000000Z';
const ulid = (n) =>
  `01ARZ3NDEKTSV4RRFFQ69G5F${String(n)
    .padStart(2, '0')
    .replace(/[0-9]/g, (d) => 'ABCDEFGHJK'[d])}`;
const vmId = (n) => `01VM00000000000000000000${String(n).padStart(2, '0')}`;

const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_STATE/calls.log"
case "$1" in
  volume)
    [ "$2" = inspect ] || exit 97
    [ -z "\${FAKE_NO_VOLUME:-}" ] && [ "$3" = "\${FAKE_VOLUME:-p_computer-runtime-state}" ]
    exit $? ;;
  run)
    shift
    while [ $# -gt 0 ] && [ "$1" != sh ]; do shift; done
    [ "$1" = sh ] && [ "$2" = -c ] || exit 96
    echo "run" >> "$FAKE_STATE/helper.log"
    exec env STATE_ROOT="$FAKE_STATE/state" sh -c "$3" sh "$5" ;;
  compose)
    shift
    while [ "$1" = --env-file ] || [ "$1" = -f ] || [ "$1" = -p ]; do
      [ "$1" != -p ] || echo "project $2" >> "$FAKE_STATE/projects.log"
      shift 2
    done
    [ "$1" = ps ] || exit 98
    [ -z "\${FAKE_RUNTIME_UP:-}" ] || echo rt123
    [ -z "\${FAKE_COMPOSE_FAIL:-}" ] || exit 1
    exit 0 ;;
esac
exit 99
`;

const FAKE_RM = `#!/bin/sh
echo "rm $*" >> "$FAKE_STATE/rm.log"
[ -z "\${FAKE_RM_FAIL:-}" ] || exit 1
[ -z "\${FAKE_RM_NOOP:-}" ] || exit 0
exec /bin/rm "$@"
`;

describe('deploy/backup/reapply-erasures.sh --store computer', () => {
  let base;
  let n = 0;
  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-reapply-computer-test-'));
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  const SUBJECTS = ['sub-a', 'sub-b', 'sub-c', 'sub-d'];
  const uidOf = (s) => ulid(SUBJECTS.indexOf(s) + 1);

  function makeInstall({ marker = [], uids, vms = [], uidsText } = {}) {
    const dir = join(base, `i${n++}`);
    const repo = join(dir, 'p');
    const state = join(dir, 'state');
    const bin = join(dir, 'bin');
    for (const d of [
      join(repo, 'deploy/backup'),
      join(repo, 'deploy/rendered'),
      join(state, 'state/firecracker'),
      bin,
    ])
      mkdirSync(d, { recursive: true });
    cpSync(
      join(repoRoot, 'deploy/backup/reapply-erasures.sh'),
      join(repo, 'deploy/backup/reapply-erasures.sh'),
    );
    for (const [f, body] of [
      ['docker', FAKE_DOCKER],
      ['rm', FAKE_RM],
    ]) {
      writeFileSync(join(bin, f), body);
      chmodSync(join(bin, f), 0o755);
    }
    for (const vm of vms) addVm(state, vm);
    const pending = join(repo, 'deploy/rendered/erasure-pending');
    writeFileSync(pending, marker.map((s, i) => `${STAMP} ${sha(s)} req-${i}\n`).join(''));
    chmodSync(pending, 0o600);
    const uidsPath = join(repo, 'deploy/rendered/erasure-uids');
    writeFileSync(
      uidsPath,
      uidsText ??
        `# resolved 20260101T000000Z\n${(uids ?? marker).map((s) => `${sha(s)} ${uidOf(s)}\n`).join('')}`,
    );
    chmodSync(uidsPath, 0o600);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_STATE: state,
      COMPOSE_PROJECT_NAME: 'p',
      MAGNET_BACKUP_IMAGE: 'alpine:test',
    };
    return { dir, repo, state, pending, uidsPath, env };
  }

  function addVm(state, { id, owner, ownerFile = true, link } = {}) {
    const d = join(state, 'state/firecracker', id);
    if (link) {
      symlinkSync(link, d);
      return;
    }
    mkdirSync(join(d, 'root'), { recursive: true });
    writeFileSync(join(d, 'root/workspace.ext4'), 'x');
    if (ownerFile) writeFileSync(join(d, 'root/owner'), owner ?? '');
  }

  const run = (inst, args, extraEnv = {}) =>
    spawnSync('bash', [join(inst.repo, 'deploy/backup/reapply-erasures.sh'), ...args], {
      env: { ...inst.env, ...extraEnv },
      encoding: 'utf8',
    });
  const apply = (inst, extraEnv) => run(inst, ['--store', 'computer', '--apply'], extraEnv);
  const vms = (inst) => readdirSync(join(inst.state, 'state/firecracker')).sort();
  const note = (inst) => join(inst.repo, 'deploy/rendered/erasure-reapplied');
  const noCalls = (inst, label) =>
    assert.equal(existsSync(join(inst.state, 'calls.log')), false, `${label}: docker was called`);
  const noHelper = (inst, label) =>
    assert.equal(existsSync(join(inst.state, 'helper.log')), false, `${label}: helper ran`);
  const modeOf = (file) => {
    const r = spawnSync('stat', ['-c', '%a', file], { encoding: 'utf8' });
    return parseInt(r.stdout.trim(), 8);
  };

  test('--apply deletes the directories owned by the listed users only, notes computer-state, keeps the marker and the list', () => {
    const [a, b, c] = ['sub-a', 'sub-b', 'sub-c'].map(uidOf);
    const inst = makeInstall({
      marker: ['sub-a', 'sub-b'],
      vms: [
        { id: vmId(1), owner: a },
        { id: vmId(2), owner: a },
        { id: vmId(3), owner: b },
        { id: vmId(4), owner: c },
      ],
    });
    const before = readFileSync(inst.uidsPath, 'utf8');
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(vms(inst), [vmId(4)]);
    assert.match(r.stderr, /holds 3 VM directories owned by the 2 user id\(s\)/);
    assert.match(
      r.stderr,
      /computer-runtime-state is clean for 2 entries \(3 VM directories deleted\)/,
    );
    assert.match(r.stderr, /Postgres rows are only re-opened/);
    const lines = readFileSync(note(inst), 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(
      lines.map((l) => l.split(' ').slice(0, 2).join(' ')).sort(),
      ['sub-a', 'sub-b'].map((s) => `${sha(s)} computer-state`).sort(),
    );
    assert.equal(modeOf(note(inst)), 0o600);
    assert.ok(existsSync(inst.pending), 'the marker stays');
    assert.equal(readFileSync(inst.uidsPath, 'utf8'), before, 'erasure-uids is not changed');
  });

  test('the helper container has no network, a read-only root and only the state volume mounted', () => {
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: uidOf('sub-a') }] });
    assert.equal(apply(inst).status, 0);
    const run1 = readFileSync(join(inst.state, 'calls.log'), 'utf8')
      .split('\n')
      .find((l) => l.startsWith('run '));
    assert.match(run1, /--network none/);
    assert.match(run1, /--read-only/);
    assert.match(run1, /no-new-privileges/);
    assert.match(run1, / -v p_computer-runtime-state:\/state /);
    assert.equal((run1.match(/ -v /g) ?? []).length, 1);
  });

  test('dry run counts only: nothing is deleted or noted and rm never runs', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({
      marker: ['sub-a'],
      vms: [
        { id: vmId(1), owner: a },
        { id: vmId(2), owner: '' },
      ],
    });
    const r = run(inst, ['--store', 'computer']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /holds 1 VM directory owned/);
    assert.match(r.stderr, /1 directory with no readable owner/);
    assert.match(r.stderr, /dry run, nothing deleted/);
    assert.deepEqual(vms(inst), [vmId(1), vmId(2)]);
    assert.equal(existsSync(note(inst)), false);
    assert.equal(existsSync(join(inst.state, 'rm.log')), false);
  });

  test('a second --apply deletes nothing more and notes each hash once', () => {
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: uidOf('sub-a') }] });
    assert.equal(apply(inst).status, 0);
    const first = readFileSync(note(inst), 'utf8');
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /holds 0 VM directories/);
    assert.equal(readFileSync(note(inst), 'utf8'), first);
  });

  test('a user with no VM directory is clean and noted', () => {
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: uidOf('sub-c') }] });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(vms(inst), [vmId(1)]);
    assert.match(readFileSync(note(inst), 'utf8'), new RegExp(`${sha('sub-a')} computer-state`));
  });

  test('an owner that only contains or extends a listed id does not match', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({
      marker: ['sub-a'],
      vms: [
        { id: vmId(1), owner: `${a}X` },
        { id: vmId(2), owner: a.slice(0, 25) },
        { id: vmId(3), owner: `${a}\n${uidOf('sub-c')}` },
        { id: vmId(4), owner: a.toLowerCase() },
      ],
    });
    const r = run(inst, ['--store', 'computer']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /holds 0 VM directories owned/);
    assert.match(r.stderr, /4 directories with no readable owner/);
  });

  test('a directory with no readable owner is reported, the listed users are still deleted, and nothing is noted', () => {
    const a = uidOf('sub-a');
    const cases = {
      'no owner file': { id: vmId(2), ownerFile: false },
      'empty owner file': { id: vmId(2), owner: '' },
      'owner is not an id': { id: vmId(2), owner: '../../etc' },
    };
    for (const [label, vm] of Object.entries(cases)) {
      const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }, vm] });
      const r = apply(inst);
      assert.equal(r.status, 1, `${label}: ${r.stderr}`);
      assert.match(
        r.stderr,
        /1 VM directory in p_computer-runtime-state with no readable owner file/,
        label,
      );
      assert.deepEqual(vms(inst), [vmId(2)], label);
      assert.equal(existsSync(note(inst)), false, label);
    }
  });

  test('a symlinked VM directory or owner file is never followed or deleted', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'] });
    const outside = join(inst.dir, 'outside');
    mkdirSync(join(outside, 'root'), { recursive: true });
    writeFileSync(join(outside, 'root/owner'), a);
    addVm(inst.state, { id: vmId(1), link: outside });
    const real = join(inst.state, 'state/firecracker', vmId(2));
    mkdirSync(join(real, 'root'), { recursive: true });
    writeFileSync(join(inst.dir, 'secret-owner'), a);
    symlinkSync(join(inst.dir, 'secret-owner'), join(real, 'root/owner'));
    const r = apply(inst);
    assert.equal(r.status, 1, r.stderr);
    assert.match(
      r.stderr,
      /2 VM directories in p_computer-runtime-state with no readable owner file/,
    );
    assert.ok(existsSync(join(outside, 'root/owner')), 'the link target is untouched');
    assert.deepEqual(vms(inst), [vmId(1), vmId(2)]);
    assert.equal(existsSync(note(inst)), false);
  });

  test('a symlinked firecracker directory is never followed (infosec L1)', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'] });
    const outside = join(inst.dir, 'outside');
    mkdirSync(join(outside, vmId(1), 'root'), { recursive: true });
    writeFileSync(join(outside, vmId(1), 'root/owner'), a);
    rmSync(join(inst.state, 'state/firecracker'), { recursive: true });
    symlinkSync(outside, join(inst.state, 'state/firecracker'));
    const r = apply(inst);
    assert.equal(r.status, 1, r.stderr);
    assert.match(
      r.stderr,
      /1 VM directory in p_computer-runtime-state with no readable owner file/,
    );
    assert.ok(existsSync(join(outside, vmId(1), 'root/owner')), 'the link target is untouched');
    assert.equal(existsSync(note(inst)), false);
  });

  test('entries whose name is not a VM id are ignored', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    for (const odd of ['.tmp', 'lost+found', 'x y']) addVm(inst.state, { id: odd, owner: a });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(vms(inst), ['.tmp', 'lost+found', 'x y']);
  });

  test('objects still present after the delete stop the run before anything is noted', () => {
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: uidOf('sub-a') }] });
    const r = apply(inst, { FAKE_RM_NOOP: '1' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(
      r.stderr,
      /1 VM directory of the listed users are still in p_computer-runtime-state/,
    );
    assert.equal(existsSync(note(inst)), false);
  });

  test('a failed delete, a missing volume, a running computer-runtime or a failed compose call exits 1 and notes nothing', () => {
    const cases = {
      'delete fails': [{ FAKE_RM_FAIL: '1' }, /could not be deleted/, true],
      'volume missing': [
        { FAKE_NO_VOLUME: '1' },
        /volume p_computer-runtime-state does not exist/,
        false,
      ],
      'runtime running': [
        { FAKE_RUNTIME_UP: '1' },
        /computer-runtime is running; stop it first/,
        false,
      ],
      'compose fails': [{ FAKE_COMPOSE_FAIL: '1' }, /cannot ask docker compose/, false],
    };
    for (const [label, [extra, msg, helper]] of Object.entries(cases)) {
      const inst = makeInstall({
        marker: ['sub-a'],
        vms: [{ id: vmId(1), owner: uidOf('sub-a') }],
      });
      const r = apply(inst, extra);
      assert.equal(r.status, 1, `${label}: ${r.stderr}`);
      assert.match(r.stderr, msg, label);
      assert.equal(existsSync(note(inst)), false, label);
      assert.equal(existsSync(join(inst.state, 'helper.log')), helper, label);
      if (!helper) assert.deepEqual(vms(inst), [vmId(1)], label);
    }
  });

  test('a bad or missing erasure-uids is refused before any docker call', () => {
    const cases = {
      'hash not in the marker': { uidsText: `${sha('sub-z')} ${ulid(1)}\n` },
      'malformed line': { uidsText: 'not a pair\n' },
      'only comments': { uidsText: '# resolved\n' },
      'one hash, two ids': {
        uidsText: `${sha('sub-a')} ${ulid(1)}\n${sha('sub-a')} ${ulid(2)}\n`,
      },
    };
    for (const [label, opts] of Object.entries(cases)) {
      const inst = makeInstall({ marker: ['sub-a'], ...opts });
      for (const args of [
        ['--store', 'computer'],
        ['--store', 'computer', '--apply'],
      ]) {
        const r = run(inst, args);
        assert.equal(r.status, 1, `${label}: ${r.stderr}`);
        noCalls(inst, label);
        assert.equal(existsSync(note(inst)), false, label);
      }
    }
    const missing = makeInstall({ marker: ['sub-a'] });
    rmSync(missing.uidsPath);
    const r = apply(missing);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /run --store uids --apply first/);
    noCalls(missing, 'missing');
    const open = makeInstall({ marker: ['sub-a'] });
    chmodSync(open.uidsPath, 0o666);
    assert.equal(apply(open).status, 1);
    noCalls(open, 'world-writable');
  });

  test('the volume name follows COMPOSE_PROJECT_NAME and a bad project name is refused', () => {
    const a = uidOf('sub-a');
    const named = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    const r = apply(named, {
      COMPOSE_PROJECT_NAME: 'magnet',
      FAKE_VOLUME: 'magnet_computer-runtime-state',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(vms(named), []);
    const bad = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    const rb = apply(bad, { COMPOSE_PROJECT_NAME: '-v /:/x' });
    assert.equal(rb.status, 1, rb.stderr);
    noHelper(bad, 'bad project');
    assert.deepEqual(vms(bad), [vmId(1)]);
  });

  const withoutProject = (inst, extra = {}) => {
    const env = { ...inst.env, ...extra };
    delete env.COMPOSE_PROJECT_NAME;
    return env;
  };
  const runWith = (inst, env) =>
    spawnSync(
      'bash',
      [join(inst.repo, 'deploy/backup/reapply-erasures.sh'), '--store', 'computer', '--apply'],
      { env, encoding: 'utf8' },
    );
  const projectsSeen = (inst) =>
    existsSync(join(inst.state, 'projects.log'))
      ? readFileSync(join(inst.state, 'projects.log'), 'utf8').trim().split('\n')
      : [];

  test('with no COMPOSE_PROJECT_NAME in the environment, the one in .env names the volume and the ps check', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    writeFileSync(join(inst.repo, '.env'), 'OTHER=1\nCOMPOSE_PROJECT_NAME=fromenv\n');
    const r = runWith(
      inst,
      withoutProject(inst, { FAKE_VOLUME: 'fromenv_computer-runtime-state' }),
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(vms(inst), []);
    assert.deepEqual(projectsSeen(inst), ['project fromenv']);
    assert.match(
      readFileSync(join(inst.state, 'calls.log'), 'utf8'),
      /volume inspect fromenv_computer-runtime-state/,
    );
  });

  test('a quoted .env value is read without its quotes', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    writeFileSync(join(inst.repo, '.env'), 'COMPOSE_PROJECT_NAME="quoted_x"  # note\n');
    const r = runWith(
      inst,
      withoutProject(inst, { FAKE_VOLUME: 'quoted_x_computer-runtime-state' }),
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(projectsSeen(inst), ['project quoted_x']);
  });

  test('an environment value equal to the one in .env is accepted', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    writeFileSync(join(inst.repo, '.env'), 'COMPOSE_PROJECT_NAME=fromenv\n');
    const r = runWith(inst, {
      ...inst.env,
      COMPOSE_PROJECT_NAME: 'fromenv',
      FAKE_VOLUME: 'fromenv_computer-runtime-state',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(projectsSeen(inst), ['project fromenv']);
  });

  test('an environment value with no project in .env is used and warned about unless it is the directory name', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    const r = runWith(inst, {
      ...inst.env,
      COMPOSE_PROJECT_NAME: 'shell',
      FAKE_VOLUME: 'shell_computer-runtime-state',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stderr,
      /reapply-erasures: warning: COMPOSE_PROJECT_NAME is 'shell' in the environment/,
    );
    assert.deepEqual(projectsSeen(inst), ['project shell']);
    const same = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    const rs = runWith(same, { ...same.env, FAKE_VOLUME: 'p_computer-runtime-state' });
    assert.equal(rs.status, 0, rs.stderr);
    assert.doesNotMatch(rs.stderr, /warning: COMPOSE_PROJECT_NAME/);
  });

  test('an environment value that differs from .env is refused before any helper runs', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    writeFileSync(join(inst.repo, '.env'), 'COMPOSE_PROJECT_NAME=fromenv\n');
    const r = runWith(inst, {
      ...inst.env,
      COMPOSE_PROJECT_NAME: 'shell',
      FAKE_VOLUME: 'shell_computer-runtime-state',
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /'shell' in the environment but 'fromenv'/);
    assert.match(r.stderr, /unset COMPOSE_PROJECT_NAME/);
    noHelper(inst, 'project mismatch');
    assert.deepEqual(vms(inst), [vmId(1)]);
  });

  test('with neither, the lowercased directory name is used', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    const r = runWith(inst, withoutProject(inst, { FAKE_VOLUME: 'p_computer-runtime-state' }));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(projectsSeen(inst), ['project p']);
  });

  test('a bad project name in .env is refused before any helper runs', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    writeFileSync(join(inst.repo, '.env'), 'COMPOSE_PROJECT_NAME=-v /:/x\n');
    const r = runWith(inst, withoutProject(inst));
    assert.equal(r.status, 1, r.stderr);
    noHelper(inst, 'bad .env project');
    assert.deepEqual(vms(inst), [vmId(1)]);
  });

  test('a VM-shaped directory outside firecracker/ is neither deleted nor counted', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    const other = join(inst.state, 'state/other', vmId(2), 'root');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'owner'), a);
    const dry = run(inst, ['--store', 'computer']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stderr, /holds 1 VM directory owned/);
    assert.match(dry.stderr, /and 0 directories with no readable owner/);
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(vms(inst), []);
    assert.ok(existsSync(join(other, 'owner')));
  });

  test('no id or hash is printed or put on a command line; ids reach the helper on stdin only', () => {
    const a = uidOf('sub-a');
    const inst = makeInstall({ marker: ['sub-a'], vms: [{ id: vmId(1), owner: a }] });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    for (const text of [r.stdout, r.stderr]) {
      assert.doesNotMatch(text, /[0-9A-HJKMNP-TV-Z]{26}/);
      assert.doesNotMatch(text, /[0-9a-f]{64}/);
    }
    const calls = readFileSync(join(inst.state, 'calls.log'), 'utf8');
    assert.doesNotMatch(calls, new RegExp(a));
    assert.doesNotMatch(calls, /[0-9a-f]{64}/);
  });
});
