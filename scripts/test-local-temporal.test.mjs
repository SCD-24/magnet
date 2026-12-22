import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localTemporalEnv } from './test-local-temporal.mjs';

test('selects the local suite and turns the local server on', () => {
  const env = localTemporalEnv({ VITEST_SUITE: 'unit', TEMPORAL_CLI_PATH: '/bin/temporal' });
  assert.equal(env.VITEST_SUITE, 'local');
  assert.equal(env.TEMPORAL_LOCAL_SERVER, '1');
  assert.equal(env.TEMPORAL_CLI_PATH, '/bin/temporal');
});
