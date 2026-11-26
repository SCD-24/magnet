import { describe, expect, it } from 'vitest';
import {
  configSchema,
  DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
  DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
  DEFAULT_AGENT_MAX_TOOL_ROUNDS,
} from './config.js';

/** A valid TEMPORAL_PAYLOAD_KEY: 32 zero bytes, a test key only. */
const PAYLOAD_KEY = 'k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

describe('configSchema', () => {
  it('applies defaults outside production', () => {
    const cfg = configSchema.parse({});
    expect(cfg.TEMPORAL_ADDRESS).toBe('localhost:7233');
    expect(cfg.TEMPORAL_NAMESPACE).toBe('default');
    expect(cfg.DATABASE_URL).toBeUndefined();
    expect(cfg.ROOM_POST_MAX_PER_TASK).toBe(3);
    expect(cfg.AGENT_MAX_TOOL_ROUNDS).toBe(200);
  });

  it('reads AGENT_MAX_TOOL_ROUNDS: unset or empty is 200, 0 is no cap, else 4 or more with no upper bound', () => {
    const rounds = (v: string) => configSchema.safeParse({ AGENT_MAX_TOOL_ROUNDS: v });
    for (const dflt of ['', '  ']) expect(rounds(dflt).data?.AGENT_MAX_TOOL_ROUNDS).toBe(200);
    expect(DEFAULT_AGENT_MAX_TOOL_ROUNDS).toBe(200);
    for (const none of ['0', ' 0 ']) expect(rounds(none).data?.AGENT_MAX_TOOL_ROUNDS).toBe(0);
    expect(rounds('4').data?.AGENT_MAX_TOOL_ROUNDS).toBe(4);
    expect(rounds('500').data?.AGENT_MAX_TOOL_ROUNDS).toBe(500);
    expect(rounds('100000').data?.AGENT_MAX_TOOL_ROUNDS).toBe(100000);
    for (const bad of ['1', '3', '-1', '12.5', 'many']) expect(rounds(bad).success).toBe(false);
  });

  it('names the minimum in the AGENT_MAX_TOOL_ROUNDS error', () => {
    const res = configSchema.safeParse({ AGENT_MAX_TOOL_ROUNDS: '3' });
    expect(res.error?.issues[0]?.message).toBe('must be 0 (no cap) or at least 4');
  });

  it('reads the default budget limits: unset or empty is 10 / 100 USD in micro-dollars, 0 is none', () => {
    const keys = [
      ['AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS', 10_000_000],
      ['AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS', 100_000_000],
    ] as const;
    expect(DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS).toBe(10_000_000);
    expect(DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS).toBe(100_000_000);
    for (const [key, dflt] of keys) {
      const read = (v: string) => configSchema.safeParse({ [key]: v });
      expect(configSchema.parse({})[key]).toBe(dflt);
      for (const empty of ['', '  ']) expect(read(empty).data?.[key]).toBe(dflt);
      for (const none of ['0', ' 0 ']) expect(read(none).data?.[key]).toBe(0);
      expect(read('1').data?.[key]).toBe(1);
      expect(read('2500000').data?.[key]).toBe(2_500_000);
      for (const bad of ['-1', '1.5', 'off', '1e30']) expect(read(bad).success).toBe(false);
    }
  });

  it('reads NATIVE_DEVELOPMENT as on only for true or 1, trimmed, any case; off by default', () => {
    const flag = (v: string) => configSchema.parse({ NATIVE_DEVELOPMENT: v }).NATIVE_DEVELOPMENT;
    for (const on of ['true', '1', ' TRUE ', 'True']) expect(flag(on)).toBe(true);
    for (const off of ['false', '0', '', 'yes', 'on']) expect(flag(off)).toBe(false);
    expect(configSchema.parse({}).NATIVE_DEVELOPMENT).toBeUndefined();
  });

  it('reads ROOM_POST_MAX_PER_TASK and rejects a cap below one', () => {
    expect(configSchema.parse({ ROOM_POST_MAX_PER_TASK: '5' }).ROOM_POST_MAX_PER_TASK).toBe(5);
    expect(configSchema.safeParse({ ROOM_POST_MAX_PER_TASK: '0' }).success).toBe(false);
  });

  it('requires DATABASE_URL and MODEL_GATEWAY_URL in production', () => {
    const res = configSchema.safeParse({ NODE_ENV: 'production' });
    expect(res.success).toBe(false);
    const paths = res.success ? [] : res.error.issues.map((i) => i.path[0]);
    expect(paths).toEqual(['TEMPORAL_PAYLOAD_KEY', 'DATABASE_URL', 'MODEL_GATEWAY_URL']);
  });

  it('accepts production with both set', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://x',
      MODEL_GATEWAY_URL: 'http://m',
      TEMPORAL_PAYLOAD_KEY: PAYLOAD_KEY,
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

  describe('MODEL_GATEWAY_TLS_*', () => {
    const tls = {
      MODEL_GATEWAY_TLS_CERT: 'c',
      MODEL_GATEWAY_TLS_KEY: 'k',
      MODEL_GATEWAY_TLS_CA: 'a',
    };

    it('defaults to plaintext (none set, http URL)', () => {
      const cfg = configSchema.parse({ MODEL_GATEWAY_URL: 'http://m' });
      expect(cfg.MODEL_GATEWAY_TLS_CERT).toBeUndefined();
    });

    it('accepts all three with an https URL', () => {
      const cfg = configSchema.parse({ ...tls, MODEL_GATEWAY_URL: 'https://m' });
      expect(cfg.MODEL_GATEWAY_TLS_CA).toBe('a');
    });

    it('rejects a partial set', () => {
      const env = { MODEL_GATEWAY_URL: 'https://m', MODEL_GATEWAY_TLS_CERT: 'c' };
      expect(configSchema.safeParse(env).success).toBe(false);
      const noCa = { ...env, MODEL_GATEWAY_TLS_KEY: 'k' };
      expect(configSchema.safeParse(noCa).success).toBe(false);
    });

    it('rejects TLS material with an http URL or no URL', () => {
      expect(configSchema.safeParse({ ...tls, MODEL_GATEWAY_URL: 'http://m' }).success).toBe(false);
      expect(configSchema.safeParse(tls).success).toBe(false);
    });
  });

  describe('ROUTINES_API_*', () => {
    const tls = {
      ROUTINES_API_TLS_CERT: 'c',
      ROUTINES_API_TLS_KEY: 'k',
      ROUTINES_API_TLS_CA: 'a',
    };

    it('is optional', () => {
      expect(configSchema.parse({}).ROUTINES_API_URL).toBeUndefined();
    });

    it('accepts an https URL with all three TLS settings', () => {
      const cfg = configSchema.parse({ ...tls, ROUTINES_API_URL: 'https://platform-api:4001' });
      expect(cfg.ROUTINES_API_URL).toBe('https://platform-api:4001');
      expect(cfg.ROUTINES_API_TLS_CA).toBe('a');
    });

    it('rejects a partial set', () => {
      expect(configSchema.safeParse({ ROUTINES_API_URL: 'https://p' }).success).toBe(false);
      expect(configSchema.safeParse(tls).success).toBe(false);
      const noCa = { ROUTINES_API_URL: 'https://p', ROUTINES_API_TLS_CERT: 'c' };
      expect(configSchema.safeParse({ ...noCa, ROUTINES_API_TLS_KEY: 'k' }).success).toBe(false);
    });

    it('rejects an http URL', () => {
      const res = configSchema.safeParse({ ...tls, ROUTINES_API_URL: 'http://platform-api:4001' });
      expect(res.success).toBe(false);
      const messages = res.success ? [] : res.error.issues.map((i) => i.message);
      expect(messages).toEqual(['ROUTINES_API_URL must be an https:// URL']);
    });
  });

  describe('MEMORY_ENGINE_*', () => {
    const tls = {
      MEMORY_ENGINE_TLS_CERT: 'c',
      MEMORY_ENGINE_TLS_KEY: 'k',
      MEMORY_ENGINE_TLS_CA: 'a',
    };

    it('is optional', () => {
      expect(configSchema.parse({}).MEMORY_ENGINE_URL).toBeUndefined();
    });

    it('accepts a plaintext http URL with no TLS settings', () => {
      expect(
        configSchema.safeParse({ MEMORY_ENGINE_URL: 'http://memory-engine:4103' }).success,
      ).toBe(true);
    });

    it('accepts an https URL with all three TLS settings', () => {
      const res = configSchema.safeParse({
        ...tls,
        MEMORY_ENGINE_URL: 'https://memory-engine:4103',
      });
      expect(res.success).toBe(true);
    });

    it('refuses a partial set with the together message', () => {
      const url = 'https://memory-engine:4103';
      const partial = configSchema.safeParse({
        MEMORY_ENGINE_URL: url,
        MEMORY_ENGINE_TLS_CERT: 'c',
      });
      const messages = partial.success ? [] : partial.error.issues.map((i) => i.message);
      expect(messages).toEqual([
        'MEMORY_ENGINE_URL, MEMORY_ENGINE_TLS_CERT, MEMORY_ENGINE_TLS_KEY and MEMORY_ENGINE_TLS_CA must be set together',
      ]);
      expect(configSchema.safeParse({ MEMORY_ENGINE_URL: url }).success).toBe(false);
      expect(configSchema.safeParse(tls).success).toBe(false);
    });
  });

  it('reports production and Guard issues together', () => {
    const res = configSchema.safeParse({ NODE_ENV: 'production', GUARD_URL: 'https://guard' });
    const paths = res.success ? [] : res.error.issues.map((i) => i.path[0]);
    expect(paths).toEqual(['TEMPORAL_PAYLOAD_KEY', 'DATABASE_URL', 'MODEL_GATEWAY_URL', undefined]);
  });

  it('takes the shared-files object store settings all together or not at all', () => {
    const all = {
      SHARED_FILES_S3_ENDPOINT: 'http://minio:9000',
      SHARED_FILES_S3_ACCESS_KEY: 'ak',
      SHARED_FILES_S3_SECRET_KEY: 'sk',
    };
    expect(configSchema.safeParse(all).success).toBe(true);
    const partial = configSchema.safeParse({ SHARED_FILES_S3_ENDPOINT: 'http://minio:9000' });
    expect(partial.success).toBe(false);
  });

  it('reads SHARED_FILES_S3_BUCKET, treating empty as unset', () => {
    const bucketOf = (env: Record<string, string>) =>
      configSchema.parse(env).SHARED_FILES_S3_BUCKET;
    expect(bucketOf({ SHARED_FILES_S3_BUCKET: 'team-files' })).toBe('team-files');
    expect(bucketOf({ SHARED_FILES_S3_BUCKET: '' })).toBeUndefined();
    expect(bucketOf({})).toBeUndefined();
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

describe('Temporal payload key config (#906)', () => {
  const prod = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://x',
    MODEL_GATEWAY_URL: 'http://m',
  };
  const issuePaths = (env: object): unknown[] => {
    const res = configSchema.safeParse(env);
    return res.success ? [] : res.error.issues.map((i) => i.path[0]);
  };

  it('is optional outside production, and an empty value counts as unset', () => {
    expect(configSchema.safeParse({}).success).toBe(true);
    expect(configSchema.parse({ TEMPORAL_PAYLOAD_KEY: '' }).TEMPORAL_PAYLOAD_KEY).toBeUndefined();
  });

  it('refuses to start in production without a key, empty included', () => {
    expect(issuePaths(prod)).toEqual(['TEMPORAL_PAYLOAD_KEY']);
    expect(issuePaths({ ...prod, TEMPORAL_PAYLOAD_KEY: '' })).toEqual(['TEMPORAL_PAYLOAD_KEY']);
    expect(configSchema.safeParse({ ...prod, TEMPORAL_PAYLOAD_KEY: PAYLOAD_KEY }).success).toBe(
      true,
    );
  });

  it('refuses a malformed key in every environment without echoing it', () => {
    for (const bad of ['0123456789abcdef0123456789abcdef0123456789abcdef', 'k1:c2hvcnQ=']) {
      const res = configSchema.safeParse({ TEMPORAL_PAYLOAD_KEY: bad });
      expect(res.success).toBe(false);
      expect(JSON.stringify(res.error?.issues)).not.toContain(bad);
    }
  });
});
