import { describe, expect, it } from 'vitest';
import { start } from './main.js';

describe('connector-runner', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start({
      PORT: 0,
      GRPC_PORT: 0,
      EGRESS_PROXY_URL: 'http://127.0.0.1:1',
      HTTP_TOOL_IDS: ['http'],
      LOG_LEVEL: 'silent',
    });
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'connector-runner' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});
