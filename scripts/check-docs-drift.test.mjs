import assert from 'node:assert/strict';
import { test } from 'node:test';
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
