import { afterEach, describe, expect, it, vi } from 'vitest';
import { start } from './main.js';

afterEach(() => vi.unstubAllEnvs());

describe('agent-registry', () => {
  it('refuses to start without DATABASE_URL in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await expect(start({ PORT: 0, GRPC_PORT: 0, LOG_LEVEL: 'silent' })).rejects.toThrow(
      /DATABASE_URL/,
    );
  });

  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start({ PORT: 0, GRPC_PORT: 0, LOG_LEVEL: 'silent' });
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'agent-registry' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});
