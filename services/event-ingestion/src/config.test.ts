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

    it.each(['http://idp/realms/magnet', 'HTTP://idp/realms/magnet', 'idp:8080/realms/magnet'])(
      'refuses OIDC_ISSUER=%s (anything but https://)',
      (url) => {
        vi.stubEnv('NODE_ENV', 'production');
        const env = { ...PRODUCTION_BASE, OIDC_ISSUER: url };
        expect(productionIssuePaths(env)).toEqual(['OIDC_ISSUER']);
        const result = configSchema.safeParse(env);
        expect(result.error?.issues[0]?.message).toMatch(/OIDC_ALLOW_INSECURE_HTTP=1/);
      },
    );

    it.each(['http://keycloak:8080/realms/magnet', 'HTTP://k/r', 'keycloak:8080/realms/magnet'])(
      'refuses OIDC_DISCOVERY_URL=%s (anything but https://)',
      (url) => {
        vi.stubEnv('NODE_ENV', 'production');
        const env = { ...PRODUCTION_BASE, OIDC_DISCOVERY_URL: url };
        expect(productionIssuePaths(env)).toEqual(['OIDC_DISCOVERY_URL']);
      },
    );

    it('accepts an https OIDC_ISSUER in any case and an empty OIDC_DISCOVERY_URL', () => {
      vi.stubEnv('NODE_ENV', 'production');
      const upper = { ...PRODUCTION_BASE, OIDC_ISSUER: 'HTTPS://idp', OIDC_DISCOVERY_URL: '' };
      expect(productionIssuePaths(upper)).toEqual([]);
      const discovery = { ...PRODUCTION_BASE, OIDC_DISCOVERY_URL: 'https://k/realms/magnet' };
      expect(productionIssuePaths(discovery)).toEqual([]);
    });

    it('accepts plaintext OIDC URLs only with OIDC_ALLOW_INSECURE_HTTP=1', () => {
      vi.stubEnv('NODE_ENV', 'production');
      const env = { ...PRODUCTION_BASE, OIDC_ISSUER: 'http://idp', OIDC_DISCOVERY_URL: 'http://k' };
      for (const notOne of ['', '0', 'true']) {
        vi.stubEnv('OIDC_ALLOW_INSECURE_HTTP', notOne);
        expect(productionIssuePaths(env)).toEqual(['OIDC_ISSUER', 'OIDC_DISCOVERY_URL']);
      }
      vi.stubEnv('OIDC_ALLOW_INSECURE_HTTP', '1');
      expect(productionIssuePaths(env)).toEqual([]);
    });

    it.each(['CHANNEL_TLS_CERT', 'CHANNEL_TLS_KEY', 'CHANNEL_TLS_CA'])('requires %s', (key) => {
      vi.stubEnv('NODE_ENV', 'production');
      const env = { ...PRODUCTION_BASE };
      delete env[key];
      expect(productionIssuePaths(env)).toEqual([key]);
    });
  });
});
