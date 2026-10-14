import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';

describe('configSchema', () => {
  it('applies defaults outside production', () => {
    const cfg = configSchema.parse({});
    expect(cfg.TEMPORAL_ADDRESS).toBe('localhost:7233');
    expect(cfg.TEMPORAL_NAMESPACE).toBe('default');
    expect(cfg.DATABASE_URL).toBeUndefined();
  });

  it('requires DATABASE_URL and MODEL_GATEWAY_URL in production', () => {
    const res = configSchema.safeParse({ NODE_ENV: 'production' });
    expect(res.success).toBe(false);
    const paths = res.success ? [] : res.error.issues.map((i) => i.path[0]);
    expect(paths).toEqual(['DATABASE_URL', 'MODEL_GATEWAY_URL']);
  });

  it('accepts production with both set', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://x',
      MODEL_GATEWAY_URL: 'http://m',
    });
    expect(res.success).toBe(true);
  });

  it('accepts no Guard TLS settings', () => {
    expect(configSchema.parse({}).GUARD_TLS_CERT).toBeUndefined();
  });

  it('accepts all three TLS settings', () => {
    const env = { GUARD_TLS_CERT: 'c', GUARD_TLS_KEY: 'k', GUARD_TLS_CA: 'a', GUARD_URL: 'u' };
    expect(configSchema.parse(env).GUARD_TLS_CA).toBe('a');
  });

  it('accepts URL + CA + DIR without static cert/key', () => {
    const env = { GUARD_URL: 'u', GUARD_TLS_CA: 'a', GUARD_TLS_DIR: '/d' };
    expect(configSchema.parse(env).GUARD_TLS_DIR).toBe('/d');
  });

  it('rejects DIR without URL and CA', () => {
    expect(configSchema.safeParse({ GUARD_TLS_DIR: '/d' }).success).toBe(false);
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

  it('reports production and Guard issues together', () => {
    const res = configSchema.safeParse({ NODE_ENV: 'production', GUARD_URL: 'https://guard' });
    const paths = res.success ? [] : res.error.issues.map((i) => i.path[0]);
    expect(paths).toEqual(['DATABASE_URL', 'MODEL_GATEWAY_URL', undefined]);
  });
});
