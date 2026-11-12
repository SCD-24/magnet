import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';

describe('configSchema', () => {
  it('keeps the brain job off by default, as deploy does', () => {
    expect(configSchema.parse({}).BRAIN_JOB_INTERVAL_MS).toBe(0);
    expect(configSchema.parse({ BRAIN_JOB_INTERVAL_MS: '60000' }).BRAIN_JOB_INTERVAL_MS).toBe(
      60_000,
    );
  });
});
