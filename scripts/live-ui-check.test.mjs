import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VIEWPORTS, evaluateCheck, parseArgs } from './live-ui-check.mjs';

test('checks both desktop and phone viewports', () => {
  assert.deepEqual(
    VIEWPORTS.map((v) => v.name),
    ['desktop', 'phone'],
  );
  assert.ok(VIEWPORTS[0].width >= 1200);
  assert.ok(VIEWPORTS[1].width <= 400);
});

test('parseArgs accepts urls, --out and --timeout-ms and rejects bad input', () => {
  assert.deepEqual(parseArgs(['https://magnet.gclab.me', '--out', '/tmp/shots']), {
    urls: ['https://magnet.gclab.me'],
    outDir: '/tmp/shots',
    timeoutMs: 20_000,
  });
  assert.equal(parseArgs([]), undefined);
  assert.equal(parseArgs(['not-a-url']), undefined);
  assert.equal(parseArgs(['https://magnet.gclab.me', '--out']), undefined);
  assert.equal(parseArgs(['https://magnet.gclab.me', '--timeout-ms', '0']), undefined);
});

test('evaluateCheck flags HTTP errors, pageerrors, console errors and horizontal overflow', () => {
  const clean = { status: 200, overflowPx: 0, pageErrors: [], consoleErrors: [] };
  assert.deepEqual(evaluateCheck(clean), { ok: true, problems: [] });

  const broken = evaluateCheck({
    status: 502,
    overflowPx: 14,
    pageErrors: ['TypeError: x'],
    consoleErrors: ['Failed to load'],
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.problems.length, 4);
  assert.match(broken.problems[0], /HTTP 502/);
  assert.match(broken.problems[3], /overflow 14px/);
});
