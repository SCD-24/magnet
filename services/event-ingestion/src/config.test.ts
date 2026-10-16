import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';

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
});
