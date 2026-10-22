import { afterEach, describe, expect, it, vi } from 'vitest';
import { optionalDeps, start } from './main.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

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
