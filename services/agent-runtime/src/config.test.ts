import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';

const TLS = {
  TOOL_REGISTRY_URL: 'https://tools',
  RUNTIME_TLS_CERT: 'c',
  RUNTIME_TLS_KEY: 'k',
  RUNTIME_TLS_CA: 'a',
};

describe('configSchema', () => {
  it('accepts no tool-registry settings', () => {
    expect(configSchema.parse({}).TOOL_REGISTRY_URL).toBeUndefined();
  });

  it('accepts the full URL + TLS set', () => {
    expect(configSchema.parse(TLS).RUNTIME_TLS_CA).toBe('a');
  });

  it('rejects a partial set', () => {
    expect(configSchema.safeParse({ RUNTIME_TLS_CERT: 'c' }).success).toBe(false);
    expect(configSchema.safeParse({ TOOL_REGISTRY_URL: 'https://t' }).success).toBe(false);
  });

  it('requires the tool-registry settings in production', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'd',
      REGISTRY_URL: 'r',
      MEMORY_ENGINE_URL: 'm',
    });
    const paths = res.success ? [] : res.error.issues.map((i) => i.path[0]);
    expect(res.success).toBe(false);
    expect(paths).toEqual(expect.arrayContaining(Object.keys(TLS)));
  });

  it('accepts production with everything set', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'd',
      REGISTRY_URL: 'r',
      MEMORY_ENGINE_URL: 'm',
      ...TLS,
    });
    expect(res.success).toBe(true);
  });
});
