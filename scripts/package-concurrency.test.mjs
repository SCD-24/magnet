import assert from 'node:assert/strict';
import { test } from 'node:test';
import { concurrencyFlag, packageConcurrency } from './package-concurrency.mjs';

const options = { name: 'X_CONCURRENCY', fallback: 2, cores: 8 };

test('uses the default when the override is unset or empty', () => {
  assert.equal(packageConcurrency(undefined, options), 2);
  assert.equal(packageConcurrency('', options), 2);
});

test('takes the override, capped at the cores', () => {
  assert.equal(packageConcurrency('4', options), 4);
  assert.equal(packageConcurrency('64', options), 8);
  assert.equal(packageConcurrency(undefined, { ...options, cores: 1 }), 1);
});

test('rejects an override that is not a positive whole number', () => {
  for (const bad of ['0', '-1', '1.5', 'many']) {
    assert.throws(() => packageConcurrency(bad, options), /X_CONCURRENCY must be a positive/);
  }
});

test('renders the pnpm flag', () => {
  assert.equal(concurrencyFlag(3), '--workspace-concurrency=3');
});
