import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
const SUBJECTS = ['sub-a', 'sub-b', 'sub-c', 'sub-d'];
const uidOf = (s) => `01ARZ3NDEKTSV4RRFFQ69G5F${'ABCDEFGHJK'[SUBJECTS.indexOf(s) + 1]}A`;

const FAKE_DOCKER_VAULT = `#!/bin/sh
echo "$*" >> "$FAKE_STATE/calls.log"
[ "$1" = compose ] || exit 99
shift
while [ "$1" = --env-file ] || [ "$1" = -f ]; do shift 2; done
if [ "$1" = ps ]; then [ -z "\${FAKE_VAULT_DOWN:-}" ] && echo vt123; exit 0; fi
if [ "$1" = exec ]; then
  shift 3
  exec env VAULT_UNSEAL_KEY_FILE="$FAKE_STATE/unseal-key" "$@"
fi
exit 98
`;

const FAKE_VAULT = `#!/usr/bin/env node
const fs = require('fs');
const st = process.env.FAKE_STATE;
const args = process.argv.slice(2);
const token = process.env.VAULT_TOKEN || '';
fs.appendFileSync(st + '/vault.log', args.join(' ') + ' | token=' + token + '\\n');
const fail = (msg, code = 1) => { process.stderr.write(msg + '\\n'); process.exit(code); };
const kvFile = st + '/kv.json';
const kv = () => JSON.parse(fs.readFileSync(kvFile, 'utf8'));
const has = (f) => args.some((a) => a === f || a.startsWith(f + '='));
const [a, b] = args;
if (a === 'operator' && b === 'generate-root') {
  if (has('-cancel')) process.exit(0);
  if (process.env.FAKE_VAULT_SEALED) fail('Error: Vault is sealed');
  if (has('-generate-otp')) { console.log('OTP-1'); process.exit(0); }
  if (has('-init')) { console.log(JSON.stringify({ nonce: 'N-1' })); process.exit(0); }
  if (has('-nonce')) {
    if (!fs.readFileSync(0, 'utf8').trim()) fail('Error: no key');
    console.log(JSON.stringify({ encoded_token: 'ENC-1' }));
    process.exit(0);
  }
  if (has('-decode')) { fs.readFileSync(0, 'utf8'); console.log('ROOT-TOKEN'); process.exit(0); }
}
if (a === 'token' && b === 'create') {
  if (token !== 'ROOT-TOKEN') fail('Error: permission denied');
  if (!args.includes('-policy=magnet-services') || !args.includes('-no-default-policy')) fail('Error: wrong policy');
  if (!args.includes('-format=json')) fail('Error: expected json output');
  console.log(JSON.stringify({ auth: { client_token: 'CHILD-TOKEN', accessor: 'CHILD-ACCESSOR', policies: ['magnet-services'] } }));
  process.exit(0);
}
if (a === 'token' && b === 'revoke') {
  if (process.env.FAKE_VAULT_REVOKE_FAIL) fail('Error: revoke failed');
  process.exit(0);
}
if (a === 'token' && b === 'capabilities') {
  if (token !== 'ROOT-TOKEN' || !has('-accessor') || args[args.indexOf('-accessor') + 1] !== 'CHILD-ACCESSOR')
    fail('Error: permission denied');
  console.log(process.env.FAKE_VAULT_CAPS || 'delete, list');
  process.exit(0);
}
if (a === 'kv' && token !== 'CHILD-TOKEN') fail('Error: permission denied');
const path = args[args.length - 1];
const deletedAny = () => fs.readFileSync(st + '/vault.log', 'utf8').includes('kv metadata delete');
if (a === 'kv' && b === 'list') {
  if (process.env.FAKE_VAULT_LIST_ERROR && (!process.env.FAKE_VAULT_LIST_ERROR_AFTER_DELETE || deletedAny())) {
    fail(process.env.FAKE_VAULT_LIST_ERROR, 2);
  }
  if (process.env.FAKE_VAULT_BAD_NAME && kv().some((p) => p.startsWith(path))) {
    console.log(JSON.stringify(['ok', 'x"; rm -rf /; "']));
    process.exit(0);
  }
  const names = new Set();
  for (const p of kv()) {
    if (!p.startsWith(path)) continue;
    const rest = p.slice(path.length);
    const i = rest.indexOf('/');
    names.add(i < 0 ? rest : rest.slice(0, i + 1));
  }
  if (names.size === 0) { console.log('{}'); process.exit(2); }
  console.log(JSON.stringify([...names]));
  process.exit(0);
}
if (a === 'kv' && b === 'metadata' && args[2] === 'delete') {
  if (process.env.FAKE_VAULT_DELETE_FAIL) fail('Error: 403');
  if (!process.env.FAKE_VAULT_DELETE_NOOP) fs.writeFileSync(kvFile, JSON.stringify(kv().filter((p) => p !== path)));
  process.exit(0);
}
fail('unexpected vault call: ' + args.join(' '), 99);
`;

describe('deploy/backup/reapply-erasures.sh --store vault', () => {
  let base;
  let n = 0;
  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-reapply-vault-test-'));
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  const keysOf = (s) => [
    `users/${uidOf(s)}/llm/anthropic`,
    `users/${uidOf(s)}/creds/conn.01`,
    `users/${uidOf(s)}/oauth/conn.01`,
    `users/${uidOf(s)}/hosts/api.example.com`,
  ];

  function makeInstall({ marker = [], uids, keys = {}, uidsText } = {}) {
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
      ['docker', FAKE_DOCKER_VAULT],
      ['vault', FAKE_VAULT],
    ]) {
      writeFileSync(join(bin, f), body);
      chmodSync(join(bin, f), 0o755);
    }
    writeFileSync(join(state, 'unseal-key'), 'unseal-key-value\n');
    writeFileSync(join(state, 'kv.json'), JSON.stringify(Object.values(keys).flat()));
    const pending = join(repo, 'deploy/rendered/erasure-pending');
    writeFileSync(pending, marker.map((s, i) => `${STAMP} ${sha(s)} req-${i}\n`).join(''));
    chmodSync(pending, 0o600);
    const uidsPath = join(repo, 'deploy/rendered/erasure-uids');
    writeFileSync(
      uidsPath,
      uidsText ??
        `# resolved ${STAMP}\n${(uids ?? marker).map((s) => `${sha(s)} ${uidOf(s)}\n`).join('')}`,
    );
    chmodSync(uidsPath, 0o600);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_STATE: state };
    return { dir, repo, state, pending, uidsPath, env };
  }
  const run = (inst, args, extraEnv = {}) =>
    spawnSync('bash', [join(inst.repo, 'deploy/backup/reapply-erasures.sh'), ...args], {
      env: { ...inst.env, ...extraEnv },
      encoding: 'utf8',
    });
  const apply = (inst, extraEnv) => run(inst, ['--store', 'vault', '--apply'], extraEnv);
  const kvOf = (inst) => JSON.parse(readFileSync(join(inst.state, 'kv.json'), 'utf8'));
  const note = (inst) => join(inst.repo, 'deploy/rendered/erasure-reapplied');
  const vaultLog = (inst) => {
    const f = join(inst.state, 'vault.log');
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
  };
  const deletes = (inst) => vaultLog(inst).filter((l) => l.startsWith('kv metadata delete'));
  const noCalls = (inst, label) => {
    assert.equal(existsSync(join(inst.state, 'calls.log')), false, `${label}: docker was called`);
    assert.equal(existsSync(join(inst.state, 'vault.log')), false, `${label}: vault was called`);
  };

  test('--apply deletes every key of the listed users, leaves other users, notes vault, keeps the marker and the list', () => {
    const inst = makeInstall({
      marker: ['sub-a', 'sub-b'],
      keys: { a: keysOf('sub-a'), b: keysOf('sub-b'), c: keysOf('sub-c') },
    });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(kvOf(inst), keysOf('sub-c'));
    assert.equal(deletes(inst).length, 8);
    assert.match(r.stderr, /8 key\(s\) of 2 user\(s\) deleted from Vault/);
    const lines = readFileSync(note(inst), 'utf8').trim().split('\n');
    assert.deepEqual(
      lines.map((l) => l.split(' ').slice(0, 2).join(' ')).sort(),
      [`${sha('sub-a')} vault`, `${sha('sub-b')} vault`].sort(),
    );
    assert.equal(existsSync(inst.pending), true);
    assert.equal(existsSync(inst.uidsPath), true);
    assert.equal(statSync600(note(inst)), true);
  });

  test('a user outside erasure-uids is untouched even when their hash is in the marker', () => {
    const inst = makeInstall({
      marker: ['sub-a', 'sub-b'],
      uids: ['sub-a'],
      keys: { a: keysOf('sub-a'), b: keysOf('sub-b') },
    });
    assert.equal(apply(inst).status, 0);
    assert.deepEqual(kvOf(inst), keysOf('sub-b'));
  });

  test('dry run counts, deletes nothing and notes nothing', () => {
    const inst = makeInstall({ marker: ['sub-a', 'sub-b'], keys: { a: keysOf('sub-a') } });
    const r = run(inst, ['--store', 'vault']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /2 user id\(s\) in erasure-uids: 1 have 4 key\(s\)/);
    assert.match(r.stderr, /dry run, nothing deleted/);
    assert.equal(deletes(inst).length, 0);
    assert.equal(kvOf(inst).length, 4);
    assert.equal(existsSync(note(inst)), false);
  });

  test('a second --apply deletes nothing and does not duplicate the note', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    assert.equal(apply(inst).status, 0);
    const first = readFileSync(note(inst), 'utf8');
    const before = deletes(inst).length;
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(deletes(inst).length, before);
    assert.equal(readFileSync(note(inst), 'utf8'), first);
  });

  test('a user with no keys is clean: nothing to delete, still noted', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { c: keysOf('sub-c') } });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(deletes(inst).length, 0);
    assert.equal(kvOf(inst).length, 4);
    assert.match(readFileSync(note(inst), 'utf8'), / vault /);
  });

  test('the root token only makes a child token; the child lists and deletes; the root is revoked last', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    const log = vaultLog(inst);
    for (const l of log.filter((x) => x.startsWith('kv '))) assert.match(l, /token=CHILD-TOKEN$/);
    assert.match(
      log.find((x) => x.startsWith('token create')),
      /token=ROOT-TOKEN$/,
    );
    assert.match(log.at(-1), /^token revoke -self \| token=ROOT-TOKEN$/);
    for (const secret of ['ROOT-TOKEN', 'CHILD-TOKEN', 'unseal-key-value', 'OTP-1', 'ENC-1'])
      assert.equal((r.stdout + r.stderr).includes(secret), false, secret);
  });

  test('the root token is revoked when a delete fails', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst, { FAKE_VAULT_DELETE_FAIL: '1' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /refused to delete/);
    assert.match(vaultLog(inst).at(-1), /^token revoke -self \| token=ROOT-TOKEN$/);
    assert.equal(existsSync(note(inst)), false);
  });

  test('a delete that did not take effect fails on the read-back and notes nothing', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst, { FAKE_VAULT_DELETE_NOOP: '1' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /still in Vault after the delete/);
    assert.equal(existsSync(note(inst)), false);
  });

  test('a sealed Vault deletes nothing and notes nothing', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst, { FAKE_VAULT_SEALED: '1' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /cannot get a short-lived token/);
    assert.equal(deletes(inst).length, 0);
    assert.equal(kvOf(inst).length, 4);
    assert.equal(existsSync(note(inst)), false);
  });

  test('a failed listing is not an empty one: a 403 stops the run before any delete and notes nothing', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst, {
      FAKE_VAULT_LIST_ERROR: 'Error listing secret/metadata/users/: permission denied (403)',
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /something other than plain key names or an empty listing/);
    assert.doesNotMatch(r.stderr, /read back: none left/);
    assert.equal(deletes(inst).length, 0);
    assert.equal(kvOf(inst).length, 4);
    assert.equal(existsSync(note(inst)), false);
    assert.match(vaultLog(inst).at(-1), /^token revoke -self \| token=ROOT-TOKEN$/);
  });

  test('a sealed Vault on listing stops the dry run too', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = run(inst, ['--store', 'vault'], {
      FAKE_VAULT_LIST_ERROR: 'Error listing secret/metadata/users/: Vault is sealed (503)',
    });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(existsSync(note(inst)), false);
  });

  test('a listing that fails only on the read-back pass records nothing', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst, {
      FAKE_VAULT_LIST_ERROR: 'Error listing secret/metadata/users/: permission denied (403)',
      FAKE_VAULT_LIST_ERROR_AFTER_DELETE: '1',
    });
    assert.equal(r.status, 1, r.stderr);
    assert.doesNotMatch(r.stderr, /read back: none left/);
    assert.equal(existsSync(note(inst)), false);
  });

  test('exit 2 with an empty object on stdout and no stderr is the only empty listing', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: {} });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /read back: none left/);
  });

  test('capabilities are read with the root token and the child accessor, never with the child token', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /read back: none left/);
    const caps = vaultLog(inst).filter((l) => l.startsWith('token capabilities'));
    assert.ok(caps.length > 0);
    for (const l of caps) {
      assert.match(l, /-accessor CHILD-ACCESSOR /);
      assert.match(l, /token=ROOT-TOKEN$/);
      assert.equal(l.includes('CHILD-TOKEN'), false);
    }
    assert.equal((r.stdout + r.stderr).includes('CHILD-ACCESSOR'), false);
  });

  test('a token without list and delete on the user subtree is refused before any listing', () => {
    for (const caps of ['deny', 'list', 'delete', 'read']) {
      const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
      const r = apply(inst, { FAKE_VAULT_CAPS: caps });
      assert.equal(r.status, 1, `${caps}: ${r.stderr}`);
      assert.match(r.stderr, /cannot list and delete/);
      assert.equal(vaultLog(inst).filter((l) => l.startsWith('kv ')).length, 0);
      assert.equal(existsSync(note(inst)), false);
      assert.match(vaultLog(inst).at(-1), /^token revoke -self \| token=ROOT-TOKEN$/);
    }
  });

  test('a missing unseal key is refused before any Vault call', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    rmSync(join(inst.state, 'unseal-key'));
    const r = apply(inst);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /no unseal key/);
    assert.equal(vaultLog(inst).length, 0);
  });

  test('a key name that is not plain is refused and nothing is deleted', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst, { FAKE_VAULT_BAD_NAME: '1' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /something other than plain key names/);
    assert.equal(deletes(inst).length, 0);
    assert.equal(existsSync(note(inst)), false);
  });

  test('a stopped vault container writes nothing and calls no vault command', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst, { FAKE_VAULT_DOWN: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /vault container is not running/);
    assert.equal(vaultLog(inst).length, 0);
    assert.equal(existsSync(note(inst)), false);
  });

  test('user ids reach the container on stdin only: never an argument, never the output', () => {
    const inst = makeInstall({ marker: ['sub-a'], keys: { a: keysOf('sub-a') } });
    const r = apply(inst);
    assert.equal(r.status, 0, r.stderr);
    const calls = readFileSync(join(inst.state, 'calls.log'), 'utf8');
    assert.equal(calls.includes(uidOf('sub-a')), false);
    assert.equal(calls.includes(sha('sub-a')), false);
    assert.equal((r.stdout + r.stderr).includes(uidOf('sub-a')), false);
    assert.equal((r.stdout + r.stderr).includes(sha('sub-a')), false);
  });

  test('a bad erasure-uids is refused before any call: missing, stale hash, malformed, duplicate user id', () => {
    const cases = {
      stale: { marker: ['sub-a'], uidsText: `${sha('sub-b')} ${uidOf('sub-b')}\n` },
      malformed: { marker: ['sub-a'], uidsText: `${sha('sub-a')} not-a-ulid\n` },
      empty: { marker: ['sub-a'], uidsText: '# only a comment\n' },
      dupUid: {
        marker: ['sub-a', 'sub-b'],
        uidsText: `${sha('sub-a')} ${uidOf('sub-a')}\n${sha('sub-b')} ${uidOf('sub-a')}\n`,
      },
      dupHash: {
        marker: ['sub-a'],
        uidsText: `${sha('sub-a')} ${uidOf('sub-a')}\n${sha('sub-a')} ${uidOf('sub-b')}\n`,
      },
    };
    for (const [label, opts] of Object.entries(cases)) {
      const inst = makeInstall({ ...opts, keys: { a: keysOf('sub-a') } });
      const r = apply(inst);
      assert.equal(r.status, 1, `${label}: ${r.stderr}`);
      noCalls(inst, label);
    }
    const gone = makeInstall({ marker: ['sub-a'] });
    rmSync(gone.uidsPath);
    assert.equal(apply(gone).status, 1);
    noCalls(gone, 'missing');
  });

  test('--store computer is still unbuilt (exit 2) and calls nothing', () => {
    const inst = makeInstall({ marker: ['sub-a'] });
    const r = run(inst, ['--store', 'computer']);
    assert.equal(r.status, 2, r.stderr);
    noCalls(inst, 'computer');
  });
});

function statSync600(file) {
  const r = spawnSync('stat', ['-c', '%a', file], { encoding: 'utf8' });
  return r.stdout.trim() === '600';
}
