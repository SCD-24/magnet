import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from './config.js';

const PRODUCTION_BASE: Record<string, string> = {
  DATABASE_URL: 'postgres://db/magnet',
  OIDC_ISSUER: 'https://idp/realms/magnet',
  OIDC_AUDIENCE: 'event-ingestion',
  WEB_ORIGIN: 'https://app.magnet.local',
  REGISTRY_URL: 'https://registry:9443',
  CHANNEL_TLS_CERT: '/tls/cert.pem',
  CHANNEL_TLS_KEY: '/tls/key.pem',
  CHANNEL_TLS_CA: '/tls/ca.pem',
};

function productionIssuePaths(env: Record<string, string>): string[] {
  const result = configSchema.safeParse(env);
  return result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
}

describe('event-ingestion config', () => {
  it('parses OIDC_DISCOVERY_URL', () => {
    const url = 'http://keycloak:8080/realms/magnet';
    expect(configSchema.parse({ OIDC_DISCOVERY_URL: url }).OIDC_DISCOVERY_URL).toBe(url);
  });

  it('treats empty OIDC_DISCOVERY_URL as unset', () => {
    expect(configSchema.parse({ OIDC_DISCOVERY_URL: '' }).OIDC_DISCOVERY_URL).toBeUndefined();
  });

  it('leaves OIDC_DISCOVERY_URL undefined when unset', () => {
    expect(configSchema.parse({}).OIDC_DISCOVERY_URL).toBeUndefined();
  });

  describe('in production', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('accepts a complete https REGISTRY_URL with channel TLS', () => {
      vi.stubEnv('NODE_ENV', 'production');
      expect(productionIssuePaths(PRODUCTION_BASE)).toEqual([]);
    });

    it.each(['http://registry:9090', 'HTTP://registry:9090', 'registry:9090'])(
      'refuses REGISTRY_URL=%s (anything but https://)',
      (url) => {
        vi.stubEnv('NODE_ENV', 'production');
        const env = { ...PRODUCTION_BASE, REGISTRY_URL: url };
        expect(productionIssuePaths(env)).toEqual(['REGISTRY_URL']);
      },
    );

    it.each(['CHANNEL_TLS_CERT', 'CHANNEL_TLS_KEY', 'CHANNEL_TLS_CA'])('requires %s', (key) => {
      vi.stubEnv('NODE_ENV', 'production');
      const env = { ...PRODUCTION_BASE };
      delete env[key];
      expect(productionIssuePaths(env)).toEqual([key]);
    });
  });
});
