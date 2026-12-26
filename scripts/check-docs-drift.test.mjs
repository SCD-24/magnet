import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { URL, fileURLToPath } from 'node:url';
import {
  checkAllDocs,
  checkRelativeLinks,
  checkRustToolchainMention,
  checkServiceCounts,
  suggestDocsForChangedFiles,
} from './check-docs-drift.mjs';

test('README service counts and per-service READMEs match services/', () => {
  assert.deepEqual(checkServiceCounts(), []);
});

test('README mentions the pinned Rust toolchain version', () => {
  assert.deepEqual(checkRustToolchainMention(), []);
});

test('README, CONTRIBUTING and docs/ have no broken relative links', () => {
  assert.deepEqual(checkRelativeLinks(), []);
});

test('checkAllDocs reports no drift on the repository', () => {
  assert.deepEqual(checkAllDocs(), []);
});

test('suggestDocsForChangedFiles maps code areas to matching docs', () => {
  assert.deepEqual(
    suggestDocsForChangedFiles([
      'services/platform-api/src/routes.ts',
      'db/migrations/0300_example.sql',
      'apps/web-app/src/settings/SettingsShell.tsx',
    ]),
    ['docs/design/visual-spec.md', 'docs/reference/api.md', 'docs/reference/data-model.md'],
  );
  assert.deepEqual(suggestDocsForChangedFiles(['README.md']), []);
});

test('--diff refuses a value that git would read as an option', () => {
  const script = fileURLToPath(new URL('./check-docs-drift.mjs', import.meta.url));
  const dir = mkdtempSync(path.join(tmpdir(), 'docs-drift-'));
  const target = path.join(dir, 'written-by-git');
  try {
    const res = spawnSync(process.execPath, [script, '--diff', `--output=${target}`], {
      encoding: 'utf8',
    });
    assert.equal(existsSync(target), false);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /^usage: /);
    assert.equal(res.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
