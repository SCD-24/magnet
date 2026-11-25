import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploymentBudgetOf } from './agent-budget-default.js';
import { DEFAULT_INTERNAL_PORT, DEFAULT_PORT, configSchema } from './config.js';
import { start } from './main.js';

describe('shared files config', () => {
  const s3 = {
    SHARED_FILES_S3_ENDPOINT: 'http://minio:9000',
    SHARED_FILES_S3_ACCESS_KEY: 'a',
    SHARED_FILES_S3_SECRET_KEY: 's',
  };

  it('accepts none or all object-store credentials, rejects a partial set', () => {
    expect(configSchema.safeParse(s3).success).toBe(true);
    expect(configSchema.safeParse({ SHARED_FILES_S3_ENDPOINT: 'http://minio:9000' }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ ...s3, SHARED_FILES_S3_ENDPOINT: '' }).success).toBe(false);
  });

  it('treats empty values as unset and coerces the quota', () => {
    const empty = { ...s3, SHARED_FILES_S3_REGION: '', SHARED_FILES_QUOTA_BYTES: '' };
    const parsed = configSchema.parse(empty);
    expect(parsed.SHARED_FILES_S3_REGION).toBeUndefined();
    expect(parsed.SHARED_FILES_QUOTA_BYTES).toBeUndefined();
    expect(configSchema.parse({ SHARED_FILES_QUOTA_BYTES: '1024' }).SHARED_FILES_QUOTA_BYTES).toBe(
      1024,
    );
  });

  it('reads SHARED_FILES_S3_BUCKET, treating empty as unset', () => {
    const bucketOf = (env: Record<string, string>) =>
      configSchema.parse(env).SHARED_FILES_S3_BUCKET;
    expect(bucketOf({ ...s3, SHARED_FILES_S3_BUCKET: 'team-files' })).toBe('team-files');
    expect(bucketOf({ ...s3, SHARED_FILES_S3_BUCKET: '' })).toBeUndefined();
    expect(bucketOf(s3)).toBeUndefined();
  });
});

describe('internal listener config', () => {
  it('leaves INTERNAL_PORT unset when empty or absent and coerces a set value', () => {
    expect(configSchema.parse({}).INTERNAL_PORT).toBeUndefined();
    expect(configSchema.parse({ INTERNAL_PORT: '' }).INTERNAL_PORT).toBeUndefined();
    expect(configSchema.parse({ INTERNAL_PORT: '4011' }).INTERNAL_PORT).toBe(4011);
    expect(configSchema.parse({ INTERNAL_PORT: '0' }).INTERNAL_PORT).toBe(0);
  });

  it('rejects a non-integer or negative INTERNAL_PORT', () => {
    expect(configSchema.safeParse({ INTERNAL_PORT: 'internal' }).success).toBe(false);
    expect(configSchema.safeParse({ INTERNAL_PORT: '40.5' }).success).toBe(false);
    expect(configSchema.safeParse({ INTERNAL_PORT: '-1' }).success).toBe(false);
  });

  it('defaults to a port other than the public one', () => {
    expect(DEFAULT_INTERNAL_PORT).not.toBe(DEFAULT_PORT);
  });
});

describe('guard config', () => {
  const all = { GUARD_URL: 'u', GUARD_TLS_CERT: 'c', GUARD_TLS_KEY: 'k', GUARD_TLS_CA: 'a' };

  it('accepts none or all guard settings, rejects a partial set', () => {
    expect(configSchema.safeParse({}).success).toBe(true);
    expect(configSchema.safeParse(all).success).toBe(true);
    expect(configSchema.safeParse({ GUARD_URL: 'u' }).success).toBe(false);
  });

  it('requires guard settings in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const base = {
      PORT: 0,
      LOG_LEVEL: 'silent',
      DATABASE_URL: 'postgres://x',
      OIDC_ISSUER: 'i',
      OIDC_AUDIENCE: 'a',
      REGISTRY_URL: 'http://r',
      WEB_ORIGIN: 'https://w',
    };
    expect(() => start(base)).toThrow(/GUARD_URL/);
    vi.unstubAllEnvs();
  });
});

describe('web search provider config', () => {
  it('accepts brave, treats empty or unset as off, and rejects anything else', () => {
    expect(configSchema.parse({ WEB_SEARCH_PROVIDER: 'brave' }).WEB_SEARCH_PROVIDER).toBe('brave');
    expect(configSchema.parse({ WEB_SEARCH_PROVIDER: '' }).WEB_SEARCH_PROVIDER).toBeUndefined();
    expect(configSchema.parse({}).WEB_SEARCH_PROVIDER).toBeUndefined();
    expect(configSchema.safeParse({ WEB_SEARCH_PROVIDER: 'bing' }).success).toBe(false);
  });
});

describe('model gateway config', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('treats an empty MODEL_GATEWAY_URL as unset', () => {
    const parsed = configSchema.parse({ MODEL_GATEWAY_URL: '' });
    expect(parsed.MODEL_GATEWAY_URL).toBeUndefined();
  });

  it('requires https in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() =>
      start({
        PORT: 0,
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'postgres://x',
        OIDC_ISSUER: 'i',
        OIDC_AUDIENCE: 'a',
        REGISTRY_URL: 'http://r',
        WEB_ORIGIN: 'https://w',
        GUARD_URL: 'u',
        GUARD_TLS_CERT: 'c',
        GUARD_TLS_KEY: 'k',
        GUARD_TLS_CA: 'a',
        MODEL_GATEWAY_URL: 'http://x',
      }),
    ).toThrow(/must be https/);
  });
});

describe('memory engine config', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('treats an empty MEMORY_ENGINE_URL as unset and keeps a set value', () => {
    expect(configSchema.parse({ MEMORY_ENGINE_URL: '' }).MEMORY_ENGINE_URL).toBeUndefined();
    expect(configSchema.parse({}).MEMORY_ENGINE_URL).toBeUndefined();
    const url = 'http://memory-engine:4103';
    expect(configSchema.parse({ MEMORY_ENGINE_URL: url }).MEMORY_ENGINE_URL).toBe(url);
  });

  it('requires https in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() =>
      start({
        PORT: 0,
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'postgres://x',
        OIDC_ISSUER: 'i',
        OIDC_AUDIENCE: 'a',
        REGISTRY_URL: 'http://r',
        WEB_ORIGIN: 'https://w',
        GUARD_URL: 'u',
        GUARD_TLS_CERT: 'c',
        GUARD_TLS_KEY: 'k',
        GUARD_TLS_CA: 'a',
        MEMORY_ENGINE_URL: 'http://x',
      }),
    ).toThrow(/MEMORY_ENGINE_URL must be https/);
  });
});

describe('tool registry config', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('treats an empty TOOL_REGISTRY_URL as unset and keeps a set value', () => {
    expect(configSchema.parse({ TOOL_REGISTRY_URL: '' }).TOOL_REGISTRY_URL).toBeUndefined();
    expect(configSchema.parse({}).TOOL_REGISTRY_URL).toBeUndefined();
    const url = 'http://tool-mcp-registry:4111';
    expect(configSchema.parse({ TOOL_REGISTRY_URL: url }).TOOL_REGISTRY_URL).toBe(url);
  });

  it('requires https in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() =>
      start({
        PORT: 0,
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'postgres://x',
        OIDC_ISSUER: 'i',
        OIDC_AUDIENCE: 'a',
        REGISTRY_URL: 'http://r',
        WEB_ORIGIN: 'https://w',
        GUARD_URL: 'u',
        GUARD_TLS_CERT: 'c',
        GUARD_TLS_KEY: 'k',
        GUARD_TLS_CA: 'a',
        TOOL_REGISTRY_URL: 'http://x',
      }),
    ).toThrow(/TOOL_REGISTRY_URL must be https/);
  });
});

describe('oauth broker config', () => {
  it('treats an empty OAUTH_BROKER_URL as unset and keeps a set value', () => {
    expect(configSchema.parse({ OAUTH_BROKER_URL: '' }).OAUTH_BROKER_URL).toBeUndefined();
    expect(configSchema.parse({}).OAUTH_BROKER_URL).toBeUndefined();
    const url = 'https://oauth-broker:4221';
    expect(configSchema.parse({ OAUTH_BROKER_URL: url }).OAUTH_BROKER_URL).toBe(url);
  });
});

describe('oidc discovery config', () => {
  it('treats empty as unset and keeps a set value', () => {
    expect(configSchema.parse({ OIDC_DISCOVERY_URL: '' }).OIDC_DISCOVERY_URL).toBeUndefined();
    expect(configSchema.parse({}).OIDC_DISCOVERY_URL).toBeUndefined();
    const url = 'http://keycloak:8080/realms/magnet';
    expect(configSchema.parse({ OIDC_DISCOVERY_URL: url }).OIDC_DISCOVERY_URL).toBe(url);
  });
});

describe('oidc https in production', () => {
  afterEach(() => vi.unstubAllEnvs());

  const issuePaths = (env: Record<string, string>): string[] => {
    const result = configSchema.safeParse(env);
    return result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
  };

  it.each(['http://idp/realms/magnet', 'HTTP://idp/realms/magnet', 'idp:8080/realms/magnet'])(
    'refuses OIDC_ISSUER=%s',
    (url) => {
      vi.stubEnv('NODE_ENV', 'production');
      expect(issuePaths({ OIDC_ISSUER: url })).toEqual(['OIDC_ISSUER']);
      const result = configSchema.safeParse({ OIDC_ISSUER: url });
      expect(result.error?.issues[0]?.message).toMatch(/OIDC_ALLOW_INSECURE_HTTP=1/);
    },
  );

  it.each(['http://keycloak:8080/realms/magnet', 'HTTP://k/r', 'keycloak:8080/realms/magnet'])(
    'refuses OIDC_DISCOVERY_URL=%s',
    (url) => {
      vi.stubEnv('NODE_ENV', 'production');
      const env = { OIDC_ISSUER: 'https://idp/realms/magnet', OIDC_DISCOVERY_URL: url };
      expect(issuePaths(env)).toEqual(['OIDC_DISCOVERY_URL']);
    },
  );

  it('accepts https in any case and an empty OIDC_DISCOVERY_URL', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(issuePaths({ OIDC_ISSUER: 'HTTPS://idp', OIDC_DISCOVERY_URL: 'https://k/r' })).toEqual(
      [],
    );
    expect(issuePaths({ OIDC_ISSUER: 'https://idp', OIDC_DISCOVERY_URL: '' })).toEqual([]);
  });

  it('accepts plaintext only with OIDC_ALLOW_INSECURE_HTTP=1', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const env = { OIDC_ISSUER: 'http://idp', OIDC_DISCOVERY_URL: 'http://k/r' };
    for (const notOne of ['', '0', 'true']) {
      vi.stubEnv('OIDC_ALLOW_INSECURE_HTTP', notOne);
      expect(issuePaths(env)).toEqual(['OIDC_ISSUER', 'OIDC_DISCOVERY_URL']);
    }
    vi.stubEnv('OIDC_ALLOW_INSECURE_HTTP', '1');
    expect(issuePaths(env)).toEqual([]);
  });

  it('accepts plaintext outside production', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(issuePaths({ OIDC_ISSUER: 'http://idp', OIDC_DISCOVERY_URL: 'http://k/r' })).toEqual([]);
  });
});

describe('native development config', () => {
  const flag = (env: Record<string, string>) => configSchema.parse(env).NATIVE_DEVELOPMENT;

  it('is off unless set to true or 1', () => {
    expect(flag({})).toBeFalsy();
    expect(flag({ NATIVE_DEVELOPMENT: '' })).toBe(false);
    expect(flag({ NATIVE_DEVELOPMENT: '0' })).toBe(false);
    expect(flag({ NATIVE_DEVELOPMENT: 'true' })).toBe(true);
    expect(flag({ NATIVE_DEVELOPMENT: '1' })).toBe(true);
  });
});

describe('registry mtls config', () => {
  it('rejects REGISTRY_MTLS_URL without all guard TLS material', () => {
    const tls = { GUARD_TLS_CERT: 'c', GUARD_TLS_KEY: 'k', GUARD_TLS_CA: 'a' };
    expect(configSchema.safeParse({ REGISTRY_MTLS_URL: 'https://r' }).success).toBe(false);
    expect(configSchema.safeParse({ REGISTRY_MTLS_URL: 'https://r', ...tls }).success).toBe(true);
  });
});

describe('production config', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('treats an empty required value as missing', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() =>
      start({
        PORT: 0,
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'postgres://x',
        OIDC_ISSUER: 'i',
        OIDC_AUDIENCE: 'a',
        REGISTRY_URL: 'http://r',
        WEB_ORIGIN: '',
      }),
    ).toThrow(/WEB_ORIGIN/);
  });
});

describe('deployment default budget config', () => {
  const limits = (env: Record<string, string>) => deploymentBudgetOf(configSchema.parse(env));
  const daily = 'AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS';
  const monthly = 'AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS';

  it('defaults to 10 / 100 USD when unset or empty, reads 0 as no limit and keeps a set value', () => {
    const fallback = { daily_usd_micros: 10_000_000, monthly_usd_micros: 100_000_000 };
    expect(limits({})).toEqual(fallback);
    expect(limits({ [daily]: '', [monthly]: ' ' })).toEqual(fallback);
    expect(limits({ [daily]: '0', [monthly]: '5' })).toEqual({
      daily_usd_micros: null,
      monthly_usd_micros: 5,
    });
  });

  it('rejects a negative or fractional limit', () => {
    expect(configSchema.safeParse({ [daily]: '-1' }).success).toBe(false);
    expect(configSchema.safeParse({ [monthly]: '1.5' }).success).toBe(false);
  });
});
