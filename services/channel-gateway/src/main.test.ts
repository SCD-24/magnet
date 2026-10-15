import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';
import { start } from './main.js';

describe('channel-gateway', () => {
  it('serves /healthz and 404s unknown paths when unconfigured', async () => {
    const handle = await start(configSchema.parse({ PORT: '0', LOG_LEVEL: 'silent' }));
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'channel-gateway' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
      expect(handle.internalPort).toBeUndefined();
    } finally {
      await handle.close();
    }
  });
});
