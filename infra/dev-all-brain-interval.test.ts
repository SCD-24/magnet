import { describe, expect, it } from 'vitest';
import { OPTIONAL_ENV_KEYS, validateEnv } from '../scripts/dev-all-env.mjs';

describe('validateEnv BRAIN_JOB_INTERVAL_MS', () => {
  it('treats BRAIN_JOB_INTERVAL_MS as optional when empty or missing', () => {
    expect(OPTIONAL_ENV_KEYS).toContain('BRAIN_JOB_INTERVAL_MS');
    expect(validateEnv('BRAIN_JOB_INTERVAL_MS=\n', '')).toEqual({ missing: [], empty: [] });
    expect(validateEnv('BRAIN_JOB_INTERVAL_MS=\n', 'BRAIN_JOB_INTERVAL_MS=')).toEqual({
      missing: [],
      empty: [],
    });
  });
});
