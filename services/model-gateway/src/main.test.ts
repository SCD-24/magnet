import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';
import { start } from './main.js';

describe('model-gateway', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start(configSchema.parse({ PORT: '0', LOG_LEVEL: 'silent' }));
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'model-gateway' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  it('builds deps and starts gRPC when Vault is configured (no operator keys)', async () => {
    const config = configSchema.parse({
      PORT: '0',
      GRPC_PORT: '0',
      LOG_LEVEL: 'silent',
      VAULT_ADDR: 'http://127.0.0.1:1',
      VAULT_TOKEN: 't',
    });
    const handle = await start(config);
    try {
      expect(handle.grpcPort).toBeGreaterThan(0);
    } finally {
      await handle.close();
    }
  });
});
