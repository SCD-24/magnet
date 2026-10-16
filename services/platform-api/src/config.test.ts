import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from './config.js';
import { start } from './main.js';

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

describe('oidc discovery config', () => {
  it('treats empty as unset and keeps a set value', () => {
    expect(configSchema.parse({ OIDC_DISCOVERY_URL: '' }).OIDC_DISCOVERY_URL).toBeUndefined();
    expect(configSchema.parse({}).OIDC_DISCOVERY_URL).toBeUndefined();
    const url = 'http://keycloak:8080/realms/magnet';
    expect(configSchema.parse({ OIDC_DISCOVERY_URL: url }).OIDC_DISCOVERY_URL).toBe(url);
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
