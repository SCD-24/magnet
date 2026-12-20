#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isExcluded, languageOf } from './no-comments/allowlist.mjs';
import { strip, violations } from './no-comments/strip.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function trackedSources(cwd = root) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd, maxBuffer: 1 << 28 }).toString();
  return out.split('\0').filter((p) => p && languageOf(p) && !isExcluded(p));
}

export function checkFiles(files, cwd = root) {
  const found = [];
  for (const file of files) {
    const text = readFileSync(resolve(cwd, file), 'utf8');
    for (const v of violations(file, text)) found.push({ file, ...v });
  }
  return found;
}

export function stripFiles(files, cwd = root) {
  const changed = [];
  for (const file of files) {
    const path = resolve(cwd, file);
    const text = readFileSync(path, 'utf8');
    const next = strip(file, text);
    if (next !== text) {
      writeFileSync(path, next);
      changed.push(file);
    }
  }
  return changed;
}

export function main(argv = process.argv.slice(2)) {
  const check = argv.includes('--check');
  const names = argv.filter((a) => !a.startsWith('--'));
  const lang = argv.find((a) => a.startsWith('--lang='))?.slice('--lang='.length);
  let files =
    names.length > 0 ? names.filter((p) => languageOf(p) && !isExcluded(p)) : trackedSources();
  if (lang) files = files.filter((p) => languageOf(p) === lang);
  if (check) {
    const found = checkFiles(files);
    for (const v of found) console.error(`${v.file}:${v.line}: comment: ${v.text}`);
    if (found.length > 0) console.error(`${found.length} comment(s) outside the allowlist`);
    return found.length > 0 ? 1 : 0;
  }
  const changed = stripFiles(files);
  console.log(`stripped ${changed.length} of ${files.length} files`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
