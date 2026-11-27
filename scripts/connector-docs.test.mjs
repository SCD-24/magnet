import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

const DOC = 'docs/connectors.md';
const TEMPLATES = 'apps/web-app/src/connections/connectorTemplates.ts';

/**
 * The vendor entries of connectorTemplates.ts, read as text so this test needs no TypeScript
 * loader. A field is `key: 'value'`, with the value on the same line or the next one.
 */
function templates() {
  const source = read(TEMPLATES);
  const start = source.indexOf('CONNECTOR_TEMPLATES');
  const blocks = source
    .slice(start)
    .split(/\n {2}\{\n/)
    .slice(1);
  const field = (block, key) => {
    const match = new RegExp(`\\n {4}${key}:\\s*(['"])(.*?)\\1,`, 's').exec(`\n${block}`);
    return match?.[2];
  };
  return blocks.map((block) => ({
    id: field(block, 'id'),
    label: field(block, 'label'),
    url: field(block, 'url'),
    tokenLabel: field(block, 'tokenLabel'),
    docsUrl: field(block, 'docsUrl'),
  }));
}

test('reads every vendor entry of the dialog', () => {
  const found = templates();
  assert.ok(found.length >= 6, `expected at least 6 entries, read ${String(found.length)}`);
  for (const entry of found) {
    for (const [key, value] of Object.entries(entry)) {
      assert.ok(value, `entry ${String(entry.id)} has no ${key}`);
    }
  }
});

test('the connector page has a row for each vendor entry, with the same values', () => {
  const doc = read(DOC);
  const rows = doc.split('\n').filter((line) => line.startsWith('| '));
  for (const entry of templates()) {
    const row = rows.find((line) => line.startsWith(`| ${entry.label} |`));
    assert.ok(row, `${DOC} has no table row for "${entry.label}"`);
    assert.ok(
      row.includes(`\`${entry.url}\``),
      `"${entry.label}": address differs from the dialog`,
    );
    assert.ok(row.includes(`| ${entry.tokenLabel} |`), `"${entry.label}": token field differs`);
    assert.ok(row.includes(`](${entry.docsUrl})`), `"${entry.label}": guide link differs`);
  }
});

test('the connector page has no broken relative links and no link to a localhost address', () => {
  const doc = read(DOC);
  for (const [, target] of doc.matchAll(/\]\(([^)]+)\)/g)) {
    assert.ok(!/localhost|127\.0\.0\.1/.test(target), `local link: ${target}`);
    if (/^https:\/\//.test(target)) continue;
    assert.ok(!/^[a-z]+:/.test(target), `unexpected scheme: ${target}`);
    const file = target.split('#')[0];
    if (file) assert.doesNotThrow(() => read(join('docs', file)), `missing file: ${target}`);
  }
});

test('the README points to the connector page', () => {
  assert.ok(read('README.md').includes('(docs/connectors.md)'));
});
