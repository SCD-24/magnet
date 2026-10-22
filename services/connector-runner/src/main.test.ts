import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start } from './main.js';

// start() serves plaintext gRPC (no GRPC_TLS_*): opt in to the dev-only mode.
beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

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
