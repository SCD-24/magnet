#!/usr/bin/env node
import console from 'node:console';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { isEntry } from './is-entry.mjs';

export const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
];

const ARGS_OFFSET = 2;
const DEFAULT_TIMEOUT_MS = 20_000;
const HTTP_ERROR_FLOOR = 400;
const USAGE_EXIT = 2;
const MAX_ERROR_CHARS = 200;
const SETTLE_TIMEOUT_MS = 5_000;
const UNICODE_ESCAPE_DIGITS = 4;
const HEX_RADIX = 16;
const WEB_PROTOCOLS = ['http:', 'https:'];

export function parseArgs(argv) {
  const urls = [];
  let outDir;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      outDir = argv[i + 1];
      i += 1;
      if (!outDir) return undefined;
    } else if (arg === '--timeout-ms') {
      timeoutMs = Number(argv[i + 1]);
      i += 1;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
    } else if (arg.startsWith('http://') || arg.startsWith('https://')) {
      urls.push(arg);
    } else {
      return undefined;
    }
  }
  if (urls.length === 0) return undefined;
  return { urls, outDir, timeoutMs };
}

function quoteError(text) {
  return JSON.stringify(text.slice(0, MAX_ERROR_CHARS)).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(HEX_RADIX).padStart(UNICODE_ESCAPE_DIGITS, '0')}`,
  );
}

export function evaluateCheck(sample) {
  const problems = [];
  for (const failure of sample.failures) problems.push(quoteError(failure));
  if (sample.status === null ? sample.failures.length === 0 : sample.status >= HTTP_ERROR_FLOOR) {
    problems.push(`HTTP ${String(sample.status ?? 'no-response')}`);
  }
  if (sample.pageErrors.length > 0) {
    problems.push(
      `${String(sample.pageErrors.length)} pageerror(s): ${quoteError(sample.pageErrors[0])}`,
    );
  }
  if (sample.consoleErrors.length > 0) {
    problems.push(
      `${String(sample.consoleErrors.length)} console error(s): ${quoteError(sample.consoleErrors[0])}`,
    );
  }
  if (sample.overflowPx > 0) {
    problems.push(`horizontal overflow ${String(sample.overflowPx)}px`);
  }
  return { ok: problems.length === 0, problems };
}

function loadPlaywright() {
  const req = createRequire(new URL('../apps/web-app/package.json', import.meta.url));
  return req('@playwright/test');
}

function slugOf(url) {
  return url
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

function pageAddress(url) {
  if (!URL.canParse(url)) return '(unreadable address)';
  const { protocol, origin, pathname } = new URL(url);
  return WEB_PROTOCOLS.includes(protocol) ? `${origin}${pathname}` : protocol;
}

function requireWebAddress(url) {
  if (!URL.canParse(url) || !WEB_PROTOCOLS.includes(new URL(url).protocol)) {
    throw new Error('the page did not end on a readable http or https address');
  }
}

async function settle(page) {
  try {
    await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS });
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
  }
}

function errorText(err) {
  return String(err?.message ?? err);
}

async function measureOverflow(page, timeoutMs) {
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`overflow not measured within ${String(timeoutMs)}ms`)),
      timeoutMs,
    );
  });
  try {
    const overflowPx = await Promise.race([
      page.evaluate(
        'Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)',
      ),
      expired,
    ]);
    if (!Number.isFinite(overflowPx)) throw new Error('overflow is not a finite number');
    return overflowPx;
  } finally {
    clearTimeout(timer);
  }
}

async function saveScreenshot(page, url, viewport, outDir) {
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${slugOf(url)}-${viewport.name}.png`);
  await page.screenshot({ path: file });
  return file;
}

async function checkOne(browser, url, viewport, opts) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  const page = await context.newPage();
  const sample = {
    url,
    viewport: viewport.name,
    status: null,
    overflowPx: 0,
    pageErrors: [],
    consoleErrors: [],
    failures: [],
  };
  page.on('pageerror', (err) => sample.pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') sample.consoleErrors.push(msg.text());
  });
  try {
    try {
      const response = await page.goto(url, { waitUntil: 'load', timeout: opts.timeoutMs });
      sample.status = response ? response.status() : null;
      sample.finalUrl = page.url();
      await settle(page);
      sample.finalUrl = page.url();
      requireWebAddress(sample.finalUrl);
      sample.overflowPx = await measureOverflow(page, opts.timeoutMs);
    } catch (err) {
      sample.failures.push(`check failed: ${errorText(err)}`);
    }
    if (opts.outDir) {
      try {
        sample.screenshot = await saveScreenshot(page, url, viewport, opts.outDir);
      } catch (err) {
        sample.failures.push(`screenshot failed: ${errorText(err)}`);
      }
    }
    return { ...sample, ...evaluateCheck(sample) };
  } finally {
    await context.close();
  }
}

function formatResult(r) {
  const redirected = r.finalUrl && pageAddress(r.finalUrl) !== pageAddress(r.url);
  const redirect = redirected ? ` -> ${pageAddress(r.finalUrl)}` : '';
  const detail = r.ok ? `HTTP ${String(r.status)}, overflow 0px` : r.problems.join('; ');
  const saved = r.screenshot ? `, saved ${r.screenshot}` : '';
  return `[${r.ok ? 'PASS' : 'FAIL'}] ${r.viewport} ${r.url}${redirect} — ${detail}${saved}`;
}

function launchBrowser() {
  return loadPlaywright().chromium.launch({ headless: true, chromiumSandbox: true });
}

export async function runLiveUiCheck(argv, launch = launchBrowser) {
  const opts = parseArgs(argv);
  if (!opts) {
    console.error(
      'usage: node scripts/live-ui-check.mjs <url> [url...] [--out <dir>] [--timeout-ms <ms>]',
    );
    return USAGE_EXIT;
  }
  const browser = await launch();
  let allOk = true;
  try {
    for (const url of opts.urls) {
      for (const viewport of VIEWPORTS) {
        const result = await checkOne(browser, url, viewport, opts);
        console.log(formatResult(result));
        allOk &&= result.ok;
      }
    }
    return allOk ? 0 : 1;
  } finally {
    await browser.close();
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  runLiveUiCheck(process.argv.slice(ARGS_OFFSET)).then((code) => process.exit(code));
}
