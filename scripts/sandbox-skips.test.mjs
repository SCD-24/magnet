import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SOCKET_TEST_SKIPS,
  isRefusal,
  resolveSocketSkips,
  skipArgs,
  skipWarning,
  socketSkips,
} from './sandbox-skips.mjs';

test('EPERM, EACCES and EAFNOSUPPORT count as a refused bind', () => {
  for (const code of ['EPERM', 'EACCES', 'EAFNOSUPPORT']) assert.equal(isRefusal({ code }), true);
});

test('any other bind error is not a refusal', () => {
  for (const code of ['EADDRINUSE', 'EADDRNOTAVAIL', 'ENOENT', undefined])
    assert.equal(isRefusal({ code }), false);
});

test('skips only when CI is unset and the probe was refused', () => {
  assert.deepEqual(socketSkips({}, { refused: true }), SOCKET_TEST_SKIPS);
  assert.deepEqual(socketSkips({}, { refused: false }), []);
});

test('never skips when CI is set, even if the probe was refused', () => {
  assert.deepEqual(socketSkips({ CI: 'true' }, { refused: true }), []);
  assert.deepEqual(socketSkips({ CI: '1' }, { refused: true }), []);
});

test('resolves to no skips when CI is set', async () => {
  assert.deepEqual(await resolveSocketSkips({ CI: '1' }), []);
});

test('skips include desktop::dial, driver::firecracker and driver::relay_tls', () => {
  assert.ok(SOCKET_TEST_SKIPS.includes('desktop::dial'));
  assert.ok(SOCKET_TEST_SKIPS.includes('driver::firecracker'));
  assert.ok(SOCKET_TEST_SKIPS.includes('driver::relay_tls'));
});

test('skipArgs puts --skip filters after --', () => {
  assert.deepEqual(skipArgs([]), []);
  assert.deepEqual(skipArgs(['a', 'b']), ['--', '--skip', 'a', '--skip', 'b']);
});

test('the warning lists every skipped filter', () => {
  const text = skipWarning(SOCKET_TEST_SKIPS);
  for (const name of SOCKET_TEST_SKIPS) assert.ok(text.includes(name));
  assert.match(text, /WARNING/);
  assert.match(text, /spire-svids/);
  assert.match(text, /EPERM\/EACCES\/EAFNOSUPPORT/);
});
