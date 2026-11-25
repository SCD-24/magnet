import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';

describe('configSchema', () => {
  it('applies defaults', () => {
    const c = configSchema.parse({});
    expect(c.PORT).toBe(4050);
    expect(c.TEMPORAL_NAMESPACE).toBe('default');
    expect(c.TRIGGER_SYNC_INTERVAL_MS).toBe(60_000);
    expect(c.CRON_TICK_MS).toBe(15_000);
    expect(c.EVENT_POLL_MS).toBe(5_000);
    expect(c.START_SWEEP_GRACE_MS).toBe(120_000);
    expect(c.ROUTINE_MAX_RUNS_PER_DAY).toBe(48);
    expect(c.USER_ROUTINE_MAX_RUNS_PER_DAY).toBe(200);
    expect(c.DATABASE_URL).toBeUndefined();
  });

  it('requires DATABASE_URL, REGISTRY_URL and TEMPORAL_ADDRESS in production', () => {
    const r = configSchema.safeParse({ NODE_ENV: 'production' });
    expect(r.success).toBe(false);
    const paths = r.success ? [] : r.error.issues.map((i) => i.path[0]);
    expect(paths).toEqual(['DATABASE_URL', 'REGISTRY_URL', 'TEMPORAL_ADDRESS']);
  });

  it('accepts a full production env', () => {
    const r = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://x',
      REGISTRY_URL: 'https://r',
      TEMPORAL_ADDRESS: 't:7233',
    });
    expect(r.success).toBe(true);
  });

  it('requires TLS material together', () => {
    expect(configSchema.safeParse({ GRPC_TLS_CERT: 'c' }).success).toBe(false);
  });
});

describe('Temporal client mTLS config (#906)', () => {
  it('accepts all three TEMPORAL_TLS_* files or none, refuses a partial set', () => {
    const all = { TEMPORAL_TLS_CERT: 'c', TEMPORAL_TLS_KEY: 'k', TEMPORAL_TLS_CA: 'a' };
    expect(configSchema.safeParse({}).success).toBe(true);
    expect(configSchema.safeParse(all).success).toBe(true);
    expect(configSchema.safeParse({ TEMPORAL_TLS_CERT: 'c', TEMPORAL_TLS_KEY: 'k' }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ TEMPORAL_TLS_SERVER_NAME: 'x' }).success).toBe(false);
  });
});
