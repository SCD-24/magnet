import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VIEWPORTS, evaluateCheck, parseArgs, runLiveUiCheck } from './live-ui-check.mjs';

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
  const clean = { status: 200, overflowPx: 0, pageErrors: [], consoleErrors: [], failures: [] };
  assert.deepEqual(evaluateCheck(clean), { ok: true, problems: [] });

  const broken = evaluateCheck({
    status: 502,
    overflowPx: 14,
    pageErrors: ['TypeError: x'],
    consoleErrors: ['Failed to load'],
    failures: [],
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.problems.length, 4);
  assert.match(broken.problems[0], /HTTP 502/);
  assert.match(broken.problems[3], /overflow 14px/);
});

test('evaluateCheck keeps page-controlled errors on one line and cuts them before quoting', () => {
  const forged = 'boom\n[PASS] desktop https://magnet.gclab.me';
  const long = 'x'.repeat(1000);
  const cut = JSON.stringify('x'.repeat(200));
  const sample = { status: 200, overflowPx: 0, failures: [] };

  assert.deepEqual(
    evaluateCheck({ ...sample, pageErrors: [forged], consoleErrors: [forged] }).problems,
    [
      '1 pageerror(s): "boom\\n[PASS] desktop https://magnet.gclab.me"',
      '1 console error(s): "boom\\n[PASS] desktop https://magnet.gclab.me"',
    ],
  );
  assert.deepEqual(
    evaluateCheck({ ...sample, pageErrors: [long], consoleErrors: [long] }).problems,
    [`1 pageerror(s): ${cut}`, `1 console error(s): ${cut}`],
  );
});

test('evaluateCheck prints page-controlled errors in ASCII and keeps the original text', () => {
  const original = 'a\u2028b\u009bc\u202ed\u{1f6d1}e';
  const { problems } = evaluateCheck({
    status: 200,
    overflowPx: 0,
    failures: [original],
    pageErrors: [original],
    consoleErrors: [original],
  });
  assert.equal(problems.length, 3);
  for (const problem of problems) {
    assert.match(problem, /^[ -~]+$/);
    assert.equal(JSON.parse(problem.slice(problem.indexOf('"'))), original);
  }
});

function fakeBrowser(pages) {
  const state = { closed: false, shots: 0 };
  const newPage = async () => {
    let site;
    let current = 'about:blank';
    return {
      on: () => undefined,
      url: () => current,
      goto: async (url, options) => {
        assert.equal(options.waitUntil, 'load');
        site = pages[url];
        if (site.refused) throw new Error('net::ERR_CONNECTION_REFUSED\n[PASS] forged');
        current = site.finalUrl ?? url;
        return { status: () => site.status ?? 200 };
      },
      waitForLoadState: async () => {
        if (site.neverQuiet) {
          throw Object.assign(new Error('Timeout 5000ms exceeded.'), { name: 'TimeoutError' });
        }
        if (site.crashes) throw new Error('Target crashed');
      },
      evaluate: async () => {
        if (site.hangs) return new Promise(() => undefined);
        if ('throws' in site) throw site.throws;
        return 'overflowPx' in site ? site.overflowPx : 0;
      },
      screenshot: async () => {
        state.shots += 1;
        if (site.noScreenshot) throw new Error('cannot capture');
        if ('screenshotThrows' in site) throw site.screenshotThrows;
      },
    };
  };
  const browser = {
    newContext: async () => ({ newPage, close: async () => undefined }),
    close: async () => {
      state.closed = true;
    },
  };
  return { state, launch: async () => browser };
}

async function smoke(t, pages, extraArgs = []) {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  const { state, launch } = fakeBrowser(pages);
  const code = await runLiveUiCheck([...Object.keys(pages), ...extraArgs], launch);
  assert.equal(state.closed, true);
  return { code, lines, state };
}

test('a refused navigation fails its own lines and the other pages still report', async (t) => {
  const { code, lines } = await smoke(t, {
    'https://down.test/': { refused: true },
    'https://up.test/': {},
  });
  assert.equal(code, 1);
  assert.deepEqual(
    lines.map((line) => line.slice(0, 6)),
    ['[FAIL]', '[FAIL]', '[PASS]', '[PASS]'],
  );
  assert.match(lines[0], /"check failed: net::ERR_CONNECTION_REFUSED\\n\[PASS\] forged"$/);
});

test('a malformed address fails its own lines and the other pages still report', async (t) => {
  const { code, lines } = await smoke(t, {
    'http://[bad/': { refused: true },
    'https://up.test/': {},
  });
  assert.equal(code, 1);
  assert.deepEqual(
    lines.map((line) => line.slice(0, 6)),
    ['[FAIL]', '[FAIL]', '[PASS]', '[PASS]'],
  );
});

test('a page that never goes quiet can still pass, a crash while settling cannot', async (t) => {
  const { code, lines } = await smoke(t, {
    'https://busy.test/': { neverQuiet: true },
    'https://crash.test/': { crashes: true },
  });
  assert.equal(code, 1);
  assert.match(lines[0], /^\[PASS\] desktop https:\/\/busy\.test\//);
  assert.match(
    lines[2],
    /^\[FAIL\] desktop https:\/\/crash\.test\/ — "check failed: Target crashed"/,
  );
});

test('clean pages exit 0 and a redirect shows the final address without its query', async (t) => {
  const { code, lines } = await smoke(t, {
    'https://app.test/': { finalUrl: 'https://app.test/login?state=s3cret' },
  });
  assert.equal(code, 0);
  assert.match(
    lines[0],
    /^\[PASS\] desktop https:\/\/app\.test\/ -> https:\/\/app\.test\/login — /,
  );
  assert.doesNotMatch(lines.join('\n'), /s3cret/);
});

test('an HTTP error, overflow or failed screenshot exits 1', async (t) => {
  const out = mkdtempSync(path.join(tmpdir(), 'live-ui-'));
  try {
    for (const site of [{ status: 500 }, { overflowPx: 3 }, { noScreenshot: true }]) {
      const { code, state } = await smoke(t, { 'https://x.test/': site }, ['--out', out]);
      assert.equal(code, 1);
      assert.equal(state.shots, VIEWPORTS.length);
      t.mock.restoreAll();
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a hung overflow measurement fails its page and the next page reports', async (t) => {
  const { code, lines } = await smoke(
    t,
    { 'https://hung.test/': { hangs: true }, 'https://up.test/': {} },
    ['--timeout-ms', '20'],
  );
  assert.equal(code, 1);
  assert.equal(lines.length, 4);
  for (const line of lines.slice(0, 2)) {
    assert.match(line, /^\[FAIL\] .*"check failed: overflow not measured within 20ms"$/);
  }
  for (const line of lines.slice(2)) assert.match(line, /^\[PASS\] /);
});

test('a thrown value that is not an Error fails its page and the next page reports', async (t) => {
  const { code, lines } = await smoke(t, {
    'https://null.test/': { throws: null },
    'https://text.test/': { throws: 'plain text' },
    'https://up.test/': {},
  });
  assert.equal(code, 1);
  assert.equal(lines.length, 6);
  assert.match(lines[0], /"check failed: null"$/);
  assert.match(lines[2], /"check failed: plain text"$/);
  assert.match(lines[4], /^\[PASS\] /);
});

test('a screenshot that throws null fails its page and the next page reports', async (t) => {
  const out = mkdtempSync(path.join(tmpdir(), 'live-ui-'));
  try {
    const { code, lines } = await smoke(
      t,
      { 'https://null.test/': { screenshotThrows: null }, 'https://up.test/': {} },
      ['--out', out],
    );
    assert.equal(code, 1);
    assert.equal(lines.length, 4);
    for (const line of lines.slice(0, 2)) {
      assert.match(line, /^\[FAIL\] .*"screenshot failed: null"$/);
    }
    for (const line of lines.slice(2)) assert.match(line, /^\[PASS\] /);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('an overflow value that is not a finite number fails without being printed', async (t) => {
  for (const overflowPx of [['5\n'], '0', null, undefined, Number.NaN, Infinity]) {
    const { code, lines } = await smoke(t, { 'https://odd.test/': { overflowPx } });
    assert.equal(code, 1);
    for (const line of lines) {
      assert.match(line, /"check failed: overflow is not a finite number"$/);
    }
    t.mock.restoreAll();
  }
});

test('a page that ends on an unreadable or non-web address fails and the next page reports', async (t) => {
  const cases = [
    ['http://[bad/', undefined, ''],
    ['https://app.test/', 'http://[bad/', ' -> (unreadable address)'],
    ['https://app.test/', 'chrome-error://chromewebdata/', ' -> chrome-error:'],
    ['https://app.test/', 'about:blank', ' -> about:'],
    ['https://app.test/', 'data:text/html,s3cret [PASS]', ' -> data:'],
    ['https://app.test/', 'blob:https://app.test/0a1b', ' -> blob:'],
  ];
  for (const [url, finalUrl, shown] of cases) {
    const { code, lines } = await smoke(t, { [url]: { finalUrl }, 'https://up.test/': {} });
    assert.equal(code, 1);
    assert.deepEqual(lines, [
      ...VIEWPORTS.map(
        (v) =>
          `[FAIL] ${v.name} ${url}${shown} — "check failed: the page did not end on a readable http or https address"`,
      ),
      ...VIEWPORTS.map((v) => `[PASS] ${v.name} https://up.test/ — HTTP 200, overflow 0px`),
    ]);
    t.mock.restoreAll();
  }
});
