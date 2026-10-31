import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@magnet/service-kit';
import { assertGuardWired, optionalDeps, start } from './main.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const fullModeEnv = {
  PORT: 0,
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://unused@127.0.0.1:1/magnet',
  OIDC_ISSUER: 'http://issuer.test/realms/magnet',
  OIDC_AUDIENCE: 'magnet-api',
  REGISTRY_URL: 'http://registry.test:4101',
  WEB_ORIGIN: 'http://localhost:5173',
} as const;
const guardTrio = { GUARD_TLS_CERT: 'cert.pem', GUARD_TLS_KEY: 'key.pem', GUARD_TLS_CA: 'ca.pem' };

describe('platform-api', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start({ PORT: 0, LOG_LEVEL: 'silent' });
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'platform-api' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});

describe('guard wiring', () => {
  it('refuses to start full mode with the GUARD_TLS_* trio and no GUARD_URL', () => {
    expect(() => start({ ...fullModeEnv, ...guardTrio })).toThrow(/GUARD_URL/);
  });

  it('accepts the trio together with GUARD_URL', () => {
    const logger = createLogger('platform-api', 'silent');
    const error = vi.spyOn(logger, 'error');
    const config = {
      PORT: 0,
      LOG_LEVEL: 'silent',
      ...guardTrio,
      GUARD_URL: 'https://policy-guard:4201',
    };
    expect(() => assertGuardWired(config, logger)).not.toThrow();
    expect(error).not.toHaveBeenCalled();
  });

  it('logs guard.disabled and does not throw when neither GUARD_URL nor the trio is set', () => {
    const logger = createLogger('platform-api', 'silent');
    const error = vi.spyOn(logger, 'error');
    expect(() => assertGuardWired({ PORT: 0, LOG_LEVEL: 'silent' }, logger)).not.toThrow();
    expect(error).toHaveBeenCalledWith(
      { event: 'guard.disabled' },
      'approvals and rules routes will answer 502',
    );
  });
});

describe('optionalDeps devPlaintextRegistryAdmin', () => {
  const config = { PORT: 0, LOG_LEVEL: 'silent' } as const;

  it('is on only with MAGNET_INSECURE_DEV_AUTH=1 outside production', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    expect(optionalDeps(config).devPlaintextRegistryAdmin).toBe(true);
    expect(optionalDeps(config).devPlaintextComputer).toBe(true);
  });

  it.each([undefined, ''])('is off when MAGNET_INSECURE_DEV_AUTH is %j', (value) => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', value);
    expect(optionalDeps(config).devPlaintextRegistryAdmin).toBe(false);
    expect(optionalDeps(config).devPlaintextComputer).toBe(false);
  });

  it('is off in production even with the opt-in', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    expect(optionalDeps(config).devPlaintextRegistryAdmin).toBe(false);
    expect(optionalDeps(config).devPlaintextComputer).toBe(false);
  });
});
