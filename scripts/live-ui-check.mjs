#!/usr/bin/env node
import console from 'node:console';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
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
  return JSON.stringify(text.slice(0, MAX_ERROR_CHARS));
}

export function evaluateCheck(sample) {
  const problems = [];
  if (sample.status === null || sample.status >= HTTP_ERROR_FLOOR) {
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

async function checkOne(browser, url, viewport, opts) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  try {
    const response = await page.goto(url, { waitUntil: 'networkidle', timeout: opts.timeoutMs });
    const status = response ? response.status() : null;
    const overflowPx = await page.evaluate(
      'Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)',
    );
    let screenshot;
    if (opts.outDir) {
      mkdirSync(opts.outDir, { recursive: true });
      screenshot = path.join(opts.outDir, `${slugOf(url)}-${viewport.name}.png`);
      await page.screenshot({ path: screenshot });
    }
    const sample = {
      url,
      viewport: viewport.name,
      status,
      overflowPx,
      pageErrors,
      consoleErrors,
      screenshot,
    };
    return { ...sample, ...evaluateCheck(sample) };
  } finally {
    await context.close();
  }
}

export async function runLiveUiCheck(argv) {
  const opts = parseArgs(argv);
  if (!opts) {
    console.error(
      'usage: node scripts/live-ui-check.mjs <url> [url...] [--out <dir>] [--timeout-ms <ms>]',
    );
    return USAGE_EXIT;
  }
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  try {
    const results = [];
    for (const url of opts.urls) {
      for (const viewport of VIEWPORTS) {
        results.push(await checkOne(browser, url, viewport, opts));
      }
    }
    for (const r of results) {
      const tag = r.ok ? 'PASS' : 'FAIL';
      const detail = r.ok
        ? `HTTP ${String(r.status)}, overflow 0px${r.screenshot ? `, saved ${r.screenshot}` : ''}`
        : r.problems.join('; ');
      console.log(`[${tag}] ${r.viewport} ${r.url} — ${detail}`);
    }
    return results.every((r) => r.ok) ? 0 : 1;
  } finally {
    await browser.close();
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  runLiveUiCheck(process.argv.slice(ARGS_OFFSET)).then((code) => process.exit(code));
}
