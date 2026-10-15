import { describe, expect, it, vi } from 'vitest';
import { configSchema } from './config.js';

const connectionClose = vi.fn().mockResolvedValue(undefined);

vi.mock('@temporalio/client', () => ({
  Connection: { connect: vi.fn().mockResolvedValue({ close: connectionClose }) },
  Client: class {},
  WorkflowIdReusePolicy: {},
  WorkflowExecutionAlreadyStartedError: class extends Error {},
}));

describe('task-scheduler start failure cleanup', () => {
  it('closes the connection and health server when a later step throws', async () => {
    const { start } = await import('./main.js');
    const config = configSchema.parse({
      PORT: '0',
      LOG_LEVEL: 'silent',
      DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none',
      REGISTRY_URL: 'http://127.0.0.1:1',
      TEMPORAL_ADDRESS: '127.0.0.1:1',
      GRPC_TLS_CERT: '/nonexistent/cert.pem',
      GRPC_TLS_KEY: '/nonexistent/key.pem',
      GRPC_TLS_CA: '/nonexistent/ca.pem',
    });
    await expect(start(config)).rejects.toThrow(/ENOENT/);
    expect(connectionClose).toHaveBeenCalledTimes(1);
  });
});
