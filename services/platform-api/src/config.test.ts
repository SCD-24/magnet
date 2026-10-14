import { afterEach, describe, expect, it, vi } from 'vitest';
import { start } from './main.js';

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
