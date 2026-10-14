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
});
