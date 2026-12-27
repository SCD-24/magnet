import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const reporter = join(dirname(fileURLToPath(import.meta.url)), 'fail-on-skip-reporter.mjs');
let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'fail-on-skip-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

function run(body) {
  const file = join(dir, 'fixture.test.mjs');
  writeFileSync(file, `import { describe, test } from 'node:test';\n${body}\n`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, file], {
    env,
    encoding: 'utf8',
  });
}

test('passes and prints nothing when every test ran', () => {
  const r = run("test('ran', () => {});");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

for (const [name, body] of [
  ['a skipped suite', "describe.skip('left out', () => { test('x', () => {}); });"],
  ['a skipped test', "test('left out', { skip: 'no tool' }, () => {});"],
  ['a test that skips itself', "test('left out', (t) => t.skip('no tool'));"],
])
  test(`fails and names ${name}`, () => {
    const r = run(body);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /1 test\(s\) or suite\(s\) skipped/);
    assert.match(r.stdout, /fixture\.test\.mjs: left out/);
  });

test('still fails when a test fails', () => {
  assert.equal(run("test('broken', () => { throw new Error('no'); });").status, 1);
});
