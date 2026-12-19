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

// deploy/backup/reapply-erasures.sh (#179, D4, first store: Keycloak). `docker compose exec -T keycloak sh -c SCRIPT`
// is replaced by a fake docker that runs SCRIPT here, against a fake kcadm that keeps the realm's users in a file.
// So the script that would run inside the container is the real one; Keycloak itself is not.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STAMP = '20260101T000000Z';

const FAKE_DOCKER = `#!/bin/sh
# compose ps -q keycloak / compose exec -T keycloak sh -c SCRIPT sh REALM OP
echo "$*" >> "$FAKE_STATE/calls.log"
[ "$1" = compose ] || exit 99
shift
while [ "$1" = --env-file ] || [ "$1" = -f ]; do shift 2; done
if [ "$1" = ps ]; then [ -z "\${FAKE_KC_DOWN:-}" ] && echo kc123; exit 0; fi
if [ "$1" = exec ]; then
  shift 3 # exec -T keycloak
  exec env KCADM="$FAKE_KCADM" KC_BOOTSTRAP_ADMIN_USERNAME=admin KC_BOOTSTRAP_ADMIN_PASSWORD=pw-secret "$@"
fi
exit 98
`;

// users file: one id per line. FAKE_KC_LOGIN_FAIL, FAKE_KC_GARBAGE, FAKE_KC_DELETE_FAIL, FAKE_KC_DELETE_NOOP model failures.
const FAKE_KCADM = `#!/bin/sh
echo "$* [pw=\${KC_CLI_PASSWORD:-}]" >> "$FAKE_STATE/kcadm.log"
case "$1 $2" in
  "config credentials") [ -z "\${FAKE_KC_LOGIN_FAIL:-}" ]; exit $? ;;
  "get users")
    [ -z "\${FAKE_KC_GARBAGE:-}" ] || { echo "<html>not json</html>"; exit 0; }
    first=0; max=100
    while [ $# -gt 0 ]; do
      if [ "$1" = -q ]; then case "$2" in first=*) first=\${2#first=} ;; max=*) max=\${2#max=} ;; esac; fi
      shift
    done
    # FAKE_KC_PAGE_CAP: a server that returns fewer rows per page than asked for.
    [ -z "\${FAKE_KC_PAGE_CAP:-}" ] || [ "$max" -le "$FAKE_KC_PAGE_CAP" ] || max=$FAKE_KC_PAGE_CAP
    tail -n +$((first + 1)) "$FAKE_STATE/users" | head -n "$max"
    exit 0 ;;
  "delete users/"*) ;;
esac
if [ "$1" = delete ]; then
  [ -z "\${FAKE_KC_DELETE_FAIL:-}" ] || exit 1
  id=\${2#users/}
  [ -n "\${FAKE_KC_DELETE_NOOP:-}" ] || { grep -vxF "$id" "$FAKE_STATE/users" > "$FAKE_STATE/users.new"; mv "$FAKE_STATE/users.new" "$FAKE_STATE/users"; }
  exit 0
fi
exit 0
`;

describe('deploy/backup/reapply-erasures.sh --store keycloak', () => {
  let base;
  let n = 0;
  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-reapply-test-'));
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  /** A fake checkout with the script, a marker listing `erased` ids by hash, and a realm holding `users`. */
  function makeInstall({ erased = [], users = [], marker } = {}) {
    const dir = join(base, `i${n++}`);
    const repo = join(dir, 'p');
    const state = join(dir, 'state');
    const bin = join(dir, 'bin');
    for (const d of [join(repo, 'deploy/backup'), join(repo, 'deploy/rendered'), state, bin])
      mkdirSync(d, { recursive: true });
    cpSync(
      join(repoRoot, 'deploy/backup/reapply-erasures.sh'),
      join(repo, 'deploy/backup/reapply-erasures.sh'),
    );
    writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
    chmodSync(join(bin, 'docker'), 0o755);
    writeFileSync(join(state, 'kcadm.sh'), FAKE_KCADM);
    chmodSync(join(state, 'kcadm.sh'), 0o755);
    writeFileSync(join(state, 'users'), users.map((u) => `${u}\n`).join(''));
    const pending = join(repo, 'deploy/rendered/erasure-pending');
    writeFileSync(
      pending,
      marker ?? erased.map((id, i) => `${STAMP} ${sha(id)} req-${i}\n`).join(''),
    );
    chmodSync(pending, 0o600);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_STATE: state,
      FAKE_KCADM: join(state, 'kcadm.sh'),
    };
    return { dir, repo, state, pending, env };
  }
  const run = (inst, args, extraEnv = {}) =>
    spawnSync('bash', [join(inst.repo, 'deploy/backup/reapply-erasures.sh'), ...args], {
      env: { ...inst.env, ...extraEnv },
      encoding: 'utf8',
    });
  const users = (inst) =>
    readFileSync(join(inst.state, 'users'), 'utf8').split('\n').filter(Boolean);
  const reapplied = (inst) => join(inst.repo, 'deploy/rendered/erasure-reapplied');

  test('--apply deletes exactly the users whose id hash is in the marker and leaves the marker', () => {
    const inst = makeInstall({
      erased: [uuid(2), uuid(5)],
      users: [uuid(1), uuid(2), uuid(3), uuid(5)],
    });
    const r = run(inst, ['--store', 'keycloak', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(users(inst), [uuid(1), uuid(3)]);
    assert.ok(existsSync(inst.pending), 'the marker is never deleted by this script');
    const note = readFileSync(reapplied(inst), 'utf8');
    for (const id of [uuid(2), uuid(5)])
      assert.match(note, new RegExp(`${sha(id)} keycloak \\d{8}T\\d{6}Z`));
    assert.match(r.stderr, /NOT removed/);
    assert.equal(statModeOf(reapplied(inst)), 0o600);
  });

  test('dry run counts and deletes nothing, records nothing', () => {
    const inst = makeInstall({ erased: [uuid(2)], users: [uuid(1), uuid(2)] });
    const r = run(inst, ['--store', 'keycloak']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(users(inst), [uuid(1), uuid(2)]);
    assert.equal(existsSync(reapplied(inst)), false);
    assert.match(r.stderr, /1 match 1 pending erasure entry/);
    assert.match(r.stderr, /dry run/);
    assert.doesNotMatch(readFileSync(join(inst.state, 'kcadm.log'), 'utf8'), /^delete /m);
  });

  test('pages through more than 100 users', () => {
    const all = Array.from({ length: 230 }, (_, i) => uuid(i + 1));
    const inst = makeInstall({ erased: [uuid(101), uuid(230)], users: all });
    const r = run(inst, ['--store', 'keycloak', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(users(inst).length, 228);
    assert.ok(!users(inst).includes(uuid(101)) && !users(inst).includes(uuid(230)));
  });

  test('a marker of thousands of entries still finds the erased user, whose hash sorts first (infosec H1)', () => {
    // `printf hashes | grep -q` under pipefail loses a match once the marker outgrows the pipe buffer.
    let victim = 1;
    while (!sha(uuid(victim)).startsWith('0')) victim++;
    const filler = Array.from({ length: 4000 }, (_, i) => `ff${String(i).padStart(62, '0')}`);
    const lines = [sha(uuid(victim)), ...filler].map((h) => `${STAMP} ${h}\n`).join('');
    const inst = makeInstall({ marker: lines, users: [uuid(victim), uuid(victim + 1000)] });
    const r = run(inst, ['--store', 'keycloak', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /1 match 4001 pending erasure entries/);
    assert.deepEqual(users(inst), [uuid(victim + 1000)]);
    assert.match(
      readFileSync(reapplied(inst), 'utf8'),
      new RegExp(`${sha(uuid(victim))} keycloak`),
    );
  });

  test('a server that caps pages below 100 rows is still read to the end (infosec F2)', () => {
    const all = Array.from({ length: 150 }, (_, i) => uuid(i + 1));
    const inst = makeInstall({ erased: [uuid(121)], users: all });
    const r = run(inst, ['--store', 'keycloak', '--apply'], { FAKE_KC_PAGE_CAP: '50' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(users(inst).length, 149);
    assert.ok(!users(inst).includes(uuid(121)));
    assert.match(r.stderr, /realm magnet has 150 user/);
    assert.match(readFileSync(reapplied(inst), 'utf8'), new RegExp(sha(uuid(121))));
  });

  test('without a working sha256 tool nothing is deleted or recorded (infosec F1)', () => {
    const inst = makeInstall({ erased: [uuid(2)], users: [uuid(1), uuid(2)] });
    // a PATH of symlinks to every command the scripts use, except sha256sum and shasum
    const tools = join(inst.dir, 'tools');
    mkdirSync(tools);
    const need =
      'bash sh env grep awk sort cut stat id mktemp wc tr date touch chmod cat sed rm mv tail head dirname uniq'.split(
        ' ',
      );
    for (const t of need) {
      const w = spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim();
      if (w) symlinkSync(w, join(tools, t));
    }
    symlinkSync(join(inst.dir, 'bin/docker'), join(tools, 'docker'));
    const r = spawnSync(
      join(tools, 'bash'),
      [join(inst.repo, 'deploy/backup/reapply-erasures.sh'), '--store', 'keycloak', '--apply'],
      {
        env: { ...inst.env, PATH: tools },
        encoding: 'utf8',
      },
    );
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /no working sha256 tool/);
    assert.deepEqual(users(inst), [uuid(1), uuid(2)]);
    assert.equal(existsSync(reapplied(inst)), false);
    assert.equal(existsSync(join(inst.state, 'calls.log')), false, 'docker was not called');
  });

  test('an entry with no user in the realm is fine: the realm is clean for it', () => {
    const inst = makeInstall({ erased: [uuid(9)], users: [uuid(1)] });
    const r = run(inst, ['--store', 'keycloak', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(users(inst), [uuid(1)]);
    assert.match(readFileSync(reapplied(inst), 'utf8'), new RegExp(sha(uuid(9))));
  });

  test('a second run changes nothing and does not duplicate the progress note', () => {
    const inst = makeInstall({ erased: [uuid(2)], users: [uuid(1), uuid(2)] });
    assert.equal(run(inst, ['--store', 'keycloak', '--apply']).status, 0);
    assert.equal(run(inst, ['--store', 'keycloak', '--apply']).status, 0);
    assert.equal(readFileSync(reapplied(inst), 'utf8').trim().split('\n').length, 1);
  });

  test('a delete that did not take effect fails on the read-back and records nothing', () => {
    const inst = makeInstall({ erased: [uuid(2)], users: [uuid(1), uuid(2)] });
    const r = run(inst, ['--store', 'keycloak', '--apply'], { FAKE_KC_DELETE_NOOP: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /still in realm/);
    assert.equal(existsSync(reapplied(inst)), false);
  });

  test('a refused delete fails and records nothing', () => {
    const inst = makeInstall({ erased: [uuid(2)], users: [uuid(2)] });
    const r = run(inst, ['--store', 'keycloak', '--apply'], { FAKE_KC_DELETE_FAIL: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refused to delete/);
    assert.equal(existsSync(reapplied(inst)), false);
  });

  test('a login failure, an unreadable answer and a stopped keycloak delete nothing', () => {
    const base1 = { erased: [uuid(2)], users: [uuid(2)] };
    for (const [env, re] of [
      [{ FAKE_KC_LOGIN_FAIL: '1' }, /cannot log in/],
      [{ FAKE_KC_GARBAGE: '1' }, /other than a list of user ids/],
      [{ FAKE_KC_DOWN: '1' }, /not running/],
    ]) {
      const inst = makeInstall(base1);
      const r = run(inst, ['--store', 'keycloak', '--apply'], env);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, re);
      assert.deepEqual(users(inst), [uuid(2)]);
      assert.equal(existsSync(reapplied(inst)), false);
    }
  });

  test('the admin password reaches kcadm only through KC_CLI_PASSWORD; no id or hash is printed', () => {
    const inst = makeInstall({ erased: [uuid(2)], users: [uuid(2)] });
    const r = run(inst, ['--store', 'keycloak', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    const calls = readFileSync(join(inst.state, 'calls.log'), 'utf8');
    assert.doesNotMatch(calls, /pw-secret/, 'no password on a docker command line');
    const kc = readFileSync(join(inst.state, 'kcadm.log'), 'utf8');
    assert.match(kc, /config credentials .*\[pw=pw-secret\]/);
    // each `compose exec` logs in again (list, delete, read-back list); no other kcadm call sees the password
    const withPw = kc.split('\n').filter((l) => l.includes('pw-secret'));
    assert.ok(withPw.length >= 1 && withPw.every((l) => l.startsWith('config credentials')));
    assert.doesNotMatch(
      kc
        .split('\n')
        .filter((l) => !l.startsWith('config'))
        .join('\n'),
      /--password|-p pw/,
    );
    for (const text of [r.stdout, r.stderr]) {
      assert.doesNotMatch(text, new RegExp(uuid(2)));
      assert.doesNotMatch(text, new RegExp(sha(uuid(2))));
    }
  });

  test('refuses a bad marker before any call: missing, symlink, group-writable, malformed, empty', () => {
    const cases = {
      missing: (i) => rmSync(i.pending),
      symlink: (i) => {
        rmSync(i.pending);
        writeFileSync(join(i.dir, 'real'), '');
        symlinkSync(join(i.dir, 'real'), i.pending);
      },
      writable: (i) => chmodSync(i.pending, 0o660),
      malformed: (i) => writeFileSync(i.pending, 'not a ledger line\n'),
      empty: (i) => writeFileSync(i.pending, '# only a comment\n'),
    };
    for (const [name, mutate] of Object.entries(cases)) {
      const inst = makeInstall({ erased: [uuid(2)], users: [uuid(2)] });
      mutate(inst);
      const r = run(inst, ['--store', 'keycloak', '--apply']);
      assert.equal(r.status, 1, `${name}: ${r.stderr}`);
      assert.equal(existsSync(join(inst.state, 'calls.log')), false, `${name}: docker was called`);
      assert.deepEqual(users(inst), [uuid(2)]);
    }
  });

  test('usage: an unbuilt store, no store and an unknown option exit 2 and call nothing', () => {
    for (const args of [['--store', 'postgres'], [], ['--store', 'keycloak', '--force']]) {
      const inst = makeInstall({ erased: [uuid(2)], users: [uuid(2)] });
      const r = run(inst, args);
      assert.equal(r.status, 2, r.stderr);
      assert.equal(existsSync(join(inst.state, 'calls.log')), false);
    }
  });

  test('KC_REALM is validated before use', () => {
    const inst = makeInstall({ erased: [uuid(2)], users: [uuid(2)] });
    for (const realm of ['..', 'a/b', 'a b', '']) {
      const r = run(inst, ['--store', 'keycloak', '--apply'], { KC_REALM: realm || '$x' });
      assert.equal(r.status, 1, `${realm}: ${r.stderr}`);
    }
    assert.equal(existsSync(join(inst.state, 'calls.log')), false);
  });
});

// --store uids: `docker compose exec -T postgres sh -c PSQL_CMD` runs here with a fake psql that records its
// environment and stdin and prints the rows of a file (`<user id> <sha256 of oidc_subject>`, as the real SQL does).
const FAKE_DOCKER_PG = `#!/bin/sh
echo "$*" >> "$FAKE_STATE/calls.log"
[ "$1" = compose ] || exit 99
shift
while [ "$1" = --env-file ] || [ "$1" = -f ]; do shift 2; done
if [ "$1" = ps ]; then [ -z "\${FAKE_PG_DOWN:-}" ] && echo pg123; exit 0; fi
if [ "$1" = exec ]; then
  shift 3 # exec -T postgres
  exec env POSTGRES_USER=magnet "$@"
fi
exit 98
`;
const FAKE_PSQL = `#!/bin/sh
echo "PGOPTIONS=$PGOPTIONS ARGS=$*" >> "$FAKE_STATE/psql.log"
cat >> "$FAKE_STATE/psql.sql"
[ -z "\${FAKE_PG_FAIL:-}" ] || exit 2
cat "$FAKE_STATE/pgusers"
`;
const ulid = (n) =>
  `01ARZ3NDEKTSV4RRFFQ69G5F${String(n)
    .padStart(2, '0')
    .replace(/[0-9]/g, (d) => 'ABCDEFGHJK'[d])}`;

describe('deploy/backup/reapply-erasures.sh --store uids', () => {
  let base;
  let n = 0;
  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-reapply-uids-test-'));
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  /** `subjects`: oidc_subject of each registry user (user i has id ulid(i+1)); `erased`: subjects in the marker. */
  function makeInstall({ erased = [], subjects = [], rows, marker } = {}) {
    const dir = join(base, `i${n++}`);
    const repo = join(dir, 'p');
    const state = join(dir, 'state');
    const bin = join(dir, 'bin');
    for (const d of [join(repo, 'deploy/backup'), join(repo, 'deploy/rendered'), state, bin])
      mkdirSync(d, { recursive: true });
    cpSync(
      join(repoRoot, 'deploy/backup/reapply-erasures.sh'),
      join(repo, 'deploy/backup/reapply-erasures.sh'),
    );
    for (const [f, body] of [
      ['docker', FAKE_DOCKER_PG],
      ['psql', FAKE_PSQL],
    ]) {
      writeFileSync(join(bin, f), body);
      chmodSync(join(bin, f), 0o755);
    }
    writeFileSync(
      join(state, 'pgusers'),
      rows ?? subjects.map((s, i) => `${ulid(i + 1)} ${sha(s)}\n`).join(''),
    );
    const pending = join(repo, 'deploy/rendered/erasure-pending');
    writeFileSync(
      pending,
      marker ?? erased.map((s, i) => `${STAMP} ${sha(s)} req-${i}\n`).join(''),
    );
    chmodSync(pending, 0o600);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_STATE: state };
    return { dir, repo, state, pending, env };
  }
  const run = (inst, args, extraEnv = {}) =>
    spawnSync('bash', [join(inst.repo, 'deploy/backup/reapply-erasures.sh'), ...args], {
      env: { ...inst.env, ...extraEnv },
      encoding: 'utf8',
    });
  const uidsFile = (inst) => join(inst.repo, 'deploy/rendered/erasure-uids');
  const leftovers = (inst) =>
    readdirSync(join(inst.repo, 'deploy/rendered')).filter((f) => f.startsWith('.erasure-uids'));

  test('--apply writes <hash> <user id> for the matching users only, mode 600, and keeps the marker', () => {
    const inst = makeInstall({
      erased: ['sub-b', 'sub-d'],
      subjects: ['sub-a', 'sub-b', 'sub-c', 'sub-d'],
    });
    const r = run(inst, ['--store', 'uids', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    const lines = readFileSync(uidsFile(inst), 'utf8').split('\n').filter(Boolean);
    assert.match(lines[0], /^# resolved \d{8}T\d{6}Z/);
    assert.deepEqual(lines.slice(1), [`${sha('sub-b')} ${ulid(2)}`, `${sha('sub-d')} ${ulid(4)}`]);
    assert.equal(statModeOf(uidsFile(inst)), 0o600);
    assert.ok(existsSync(inst.pending), 'the marker is never deleted by this script');
    assert.equal(
      existsSync(join(inst.repo, 'deploy/rendered/erasure-reapplied')),
      false,
      'no progress note: nothing was erased',
    );
    assert.deepEqual(leftovers(inst), []);
    assert.match(r.stderr, /2 user\(s\) match 2 of 2 pending erasure entries/);
    assert.match(r.stderr, /NOTHING was deleted/);
  });

  test('dry run writes no file and prints counts only', () => {
    const inst = makeInstall({ erased: ['sub-b'], subjects: ['sub-a', 'sub-b'] });
    const r = run(inst, ['--store', 'uids']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(uidsFile(inst)), false);
    assert.match(r.stderr, /1 user\(s\) match 1 of 1 pending erasure entry/);
    assert.match(r.stderr, /dry run/);
  });

  test('the session is read-only, the SQL is a constant and no id, hash or password is printed', () => {
    const inst = makeInstall({ erased: ['sub-b'], subjects: ['sub-b'] });
    const r = run(inst, ['--store', 'uids', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    const log = readFileSync(join(inst.state, 'psql.log'), 'utf8');
    assert.match(log, /PGOPTIONS=-c default_transaction_read_only=on/);
    const sql = readFileSync(join(inst.state, 'psql.sql'), 'utf8');
    assert.match(
      sql,
      /^SELECT id, encode\(sha256\(convert_to\(oidc_subject, 'UTF8'\)\), 'hex'\) FROM registry\."user"/,
    );
    assert.doesNotMatch(sql, /INSERT|UPDATE|DELETE|DROP/i);
    assert.doesNotMatch(sql, new RegExp(sha('sub-b')), 'no marker value reaches the SQL');
    const calls = readFileSync(join(inst.state, 'calls.log'), 'utf8');
    assert.doesNotMatch(calls, new RegExp(sha('sub-b')));
    for (const text of [r.stdout, r.stderr]) {
      assert.doesNotMatch(text, new RegExp(ulid(1)));
      assert.doesNotMatch(text, new RegExp(sha('sub-b')));
    }
  });

  test('an entry that matches no user is counted, and an empty result still writes the header', () => {
    const inst = makeInstall({ erased: ['gone'], subjects: ['sub-a'] });
    const r = run(inst, ['--store', 'uids', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stderr,
      /0 user\(s\) match 0 of 1 pending erasure entry; 1 entry matched no user/,
    );
    const lines = readFileSync(uidsFile(inst), 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^# resolved /);
  });

  test('--apply with no registry user at all refuses and writes nothing; the dry run only reports (infosec L1)', () => {
    const inst = makeInstall({ erased: ['sub-b'], rows: '' });
    writeFileSync(uidsFile(inst), 'earlier answer\n');
    const dry = run(inst, ['--store', 'uids']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stderr, /registry has 0 user\(s\)/);
    const r = run(inst, ['--store', 'uids', '--apply']);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /no user with an OIDC subject: wrong or half-done restore\? nothing written/);
    assert.equal(readFileSync(uidsFile(inst), 'utf8'), 'earlier answer\n');
    assert.deepEqual(leftovers(inst), []);
  });

  test('fewer users resolved than entries warns (counts only) and still writes (infosec L1)', () => {
    const inst = makeInstall({ erased: ['sub-b', 'gone'], subjects: ['sub-a', 'sub-b'] });
    const r = run(inst, ['--store', 'uids', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /warning: 1 of 2 pending erasure entries matched no registry user/);
    assert.deepEqual(
      readFileSync(uidsFile(inst), 'utf8')
        .split('\n')
        .filter((l) => !l.startsWith('#') && l),
      [`${sha('sub-b')} ${ulid(2)}`],
    );
    const all = run(makeInstall({ erased: ['sub-b'], subjects: ['sub-b'] }), [
      '--store',
      'uids',
      '--apply',
    ]);
    assert.doesNotMatch(all.stderr, /warning/, 'no warning when every entry resolved');
  });

  test('a subject under two issuers resolves to both users', () => {
    const inst = makeInstall({
      erased: ['sub-b'],
      rows: `${ulid(1)} ${sha('sub-b')}\n${ulid(2)} ${sha('sub-b')}\n`,
    });
    const r = run(inst, ['--store', 'uids', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /2 user\(s\) match 1 of 1 pending erasure entry/);
    assert.deepEqual(
      readFileSync(uidsFile(inst), 'utf8')
        .split('\n')
        .filter((l) => !l.startsWith('#') && l),
      [`${sha('sub-b')} ${ulid(1)}`, `${sha('sub-b')} ${ulid(2)}`],
    );
  });

  test('a run replaces the file as a whole: an older answer does not survive', () => {
    const inst = makeInstall({ erased: ['sub-b'], subjects: ['sub-b'] });
    writeFileSync(uidsFile(inst), `${sha('stale')} ${ulid(9)}\n`);
    assert.equal(run(inst, ['--store', 'uids', '--apply']).status, 0);
    assert.doesNotMatch(readFileSync(uidsFile(inst), 'utf8'), new RegExp(ulid(9)));
  });

  test('a marker of thousands of entries still finds the user whose hash sorts first', () => {
    let victim = 'v0';
    for (let i = 0; !sha(victim).startsWith('0'); i++) victim = `v${i}`;
    const filler = Array.from({ length: 4000 }, (_, i) => `ff${String(i).padStart(62, '0')}`);
    const lines = [sha(victim), ...filler].map((h) => `${STAMP} ${h}\n`).join('');
    const inst = makeInstall({ marker: lines, subjects: ['other', victim] });
    const r = run(inst, ['--store', 'uids', '--apply']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /1 user\(s\) match 1 of 4001 pending erasure entries/);
    assert.match(readFileSync(uidsFile(inst), 'utf8'), new RegExp(`${sha(victim)} ${ulid(2)}`));
  });

  test('a stopped postgres, a failing psql and an unreadable answer write nothing', () => {
    for (const [env, rows, re] of [
      [{ FAKE_PG_DOWN: '1' }, undefined, /postgres container is not running/],
      [{ FAKE_PG_FAIL: '1' }, undefined, /psql in the postgres container failed/],
      [{}, '<html>not rows</html>\n', /something other than/],
      [{}, `${ulid(1)} nothex\n`, /something other than/],
      [{}, `lower-case-id ${sha('sub-b')}\n`, /something other than/],
      [{}, `${ulid(1)} ${sha('sub-b')} extra\n`, /something other than/],
    ]) {
      const inst = makeInstall({ erased: ['sub-b'], subjects: ['sub-b'], rows });
      writeFileSync(uidsFile(inst), 'earlier answer\n');
      const r = run(inst, ['--store', 'uids', '--apply'], env);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, re);
      assert.equal(
        readFileSync(uidsFile(inst), 'utf8'),
        'earlier answer\n',
        'the earlier file is untouched',
      );
      assert.deepEqual(leftovers(inst), []);
    }
  });

  test('refuses a bad marker before any call', () => {
    const cases = {
      missing: (i) => rmSync(i.pending),
      writable: (i) => chmodSync(i.pending, 0o660),
      malformed: (i) => writeFileSync(i.pending, 'not a ledger line\n'),
    };
    for (const [name, mutate] of Object.entries(cases)) {
      const inst = makeInstall({ erased: ['sub-b'], subjects: ['sub-b'] });
      mutate(inst);
      const r = run(inst, ['--store', 'uids', '--apply']);
      assert.equal(r.status, 1, `${name}: ${r.stderr}`);
      assert.equal(existsSync(join(inst.state, 'calls.log')), false, `${name}: docker was called`);
      assert.equal(existsSync(uidsFile(inst)), false);
    }
  });

  test('KC_REALM does not matter for uids; vault, minio and postgres stay unbuilt (exit 2)', () => {
    const inst = makeInstall({ erased: ['sub-b'], subjects: ['sub-b'] });
    assert.equal(run(inst, ['--store', 'uids'], { KC_REALM: '..' }).status, 0);
    for (const store of ['postgres', 'vault', 'minio']) {
      const r = run(inst, ['--store', store]);
      assert.equal(r.status, 2, r.stderr);
    }
  });
});

function statModeOf(file) {
  const r = spawnSync('stat', ['-c', '%a', file], { encoding: 'utf8' });
  return parseInt(r.stdout.trim(), 8);
}
