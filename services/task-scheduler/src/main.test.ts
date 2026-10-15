import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';
import { start } from './main.js';

describe('task-scheduler', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start(configSchema.parse({ PORT: '0', LOG_LEVEL: 'silent' }));
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'task-scheduler' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  it('throws in production without DATABASE_URL', async () => {
    const config = { ...configSchema.parse({ LOG_LEVEL: 'silent' }), NODE_ENV: 'production' };
    await expect(start(config)).rejects.toThrow('DATABASE_URL is required');
  });
});
