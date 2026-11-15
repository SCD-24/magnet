import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SOCKET_TEST_SKIPS, skipArgs, skipWarning, socketSkips } from './sandbox-skips.mjs';

test('skips only when CI is unset and the probe was refused', () => {
  assert.deepEqual(socketSkips({}, { refused: true }), SOCKET_TEST_SKIPS);
  assert.deepEqual(socketSkips({}, { refused: false }), []);
});

test('never skips when CI is set, even if the probe was refused', () => {
  assert.deepEqual(socketSkips({ CI: 'true' }, { refused: true }), []);
  assert.deepEqual(socketSkips({ CI: '1' }, { refused: true }), []);
});

test('skips include desktop::dial and driver::firecracker', () => {
  assert.ok(SOCKET_TEST_SKIPS.includes('desktop::dial'));
  assert.ok(SOCKET_TEST_SKIPS.includes('driver::firecracker'));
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
});
