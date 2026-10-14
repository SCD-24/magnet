import { describe, expect, it } from 'vitest';
import { start } from './main.js';

describe('agent-runtime', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start({
      PORT: 0,
      LOG_LEVEL: 'silent',
      TEMPORAL_ADDRESS: 'localhost:7233',
      TEMPORAL_NAMESPACE: 'default',
    });
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'agent-runtime' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});
