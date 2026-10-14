import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';

describe('configSchema', () => {
  it('accepts no Guard TLS settings', () => {
    expect(configSchema.parse({}).GUARD_TLS_CERT).toBeUndefined();
  });

  it('accepts all three TLS settings', () => {
    const env = { GUARD_TLS_CERT: 'c', GUARD_TLS_KEY: 'k', GUARD_TLS_CA: 'a', GUARD_URL: 'u' };
    expect(configSchema.parse(env).GUARD_TLS_CA).toBe('a');
  });

  it('rejects a partial TLS set', () => {
    expect(configSchema.safeParse({ GUARD_TLS_CERT: 'c' }).success).toBe(false);
  });

  it('rejects GUARD_URL without TLS material', () => {
    expect(configSchema.safeParse({ GUARD_URL: 'https://guard' }).success).toBe(false);
  });

  it('rejects TLS material without GUARD_URL', () => {
    const env = { GUARD_TLS_CERT: 'c', GUARD_TLS_KEY: 'k', GUARD_TLS_CA: 'a' };
    expect(configSchema.safeParse(env).success).toBe(false);
  });
});
