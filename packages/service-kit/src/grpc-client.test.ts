import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Principals } from '@magnet/guard-proto';
import { createLogger } from './logger.js';
import { startGrpcServer } from './grpc.js';
import type { GrpcServer } from './grpc.js';
import { createGrpcClient } from './grpc-client.js';

let handle: GrpcServer | undefined;
const logger = createLogger('demo', 'info', { write: () => undefined });

beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.unstubAllEnvs();
});

describe('createGrpcClient', () => {
  it('calls a startGrpcServer server', async () => {
    handle = await startGrpcServer({
      service: 'demo',
      port: 0,
      host: '127.0.0.1',
      logger,
      routes: (router) => {
        router.service(Principals, {
          getAgentPrincipal: (req) => ({ agentId: req.agentId, userId: req.userId, status: 'ok' }),
        });
      },
    });
    const client = createGrpcClient(Principals, { baseUrl: `http://127.0.0.1:${handle.port}` });
    const res = await client.getAgentPrincipal({ userId: 'u', agentId: 'a' });
    expect(res.agentId).toBe('a');
    expect(res.status).toBe('ok');
  });
});
