import http2 from 'node:http2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { Principals } from '@magnet/guard-proto';
import { createLogger } from './logger.js';
import { startGrpcServer } from './grpc.js';
import type { GrpcServer } from './grpc.js';
import { resetInsecureDevAuthWarning } from './insecure-dev-auth.js';

let handle: GrpcServer | undefined;
const sink = { write: () => undefined };
const logger = createLogger('demo', 'info', sink);

beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
  resetInsecureDevAuthWarning();
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.unstubAllEnvs();
});

const routes = (router: Parameters<Parameters<typeof startGrpcServer>[0]['routes']>[0]): void => {
  router.service(Principals, {
    getAgentPrincipal: (req) => ({ agentId: req.agentId, userId: req.userId, status: 'active' }),
  });
};

describe('startGrpcServer', () => {
  it('serves a unary call over h2c on an ephemeral port', async () => {
    handle = await startGrpcServer({ service: 'demo', port: 0, host: '127.0.0.1', logger, routes });
    expect(handle.port).toBeGreaterThan(0);
    const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${handle.port}` });
    const client = createClient(Principals, transport);
    const res = await client.getAgentPrincipal({ userId: 'u1', agentId: 'a1' });
    expect(res.agentId).toBe('a1');
    expect(res.status).toBe('active');
  });

  it('rejects Connect-protocol requests', async () => {
    handle = await startGrpcServer({ service: 'demo', port: 0, host: '127.0.0.1', logger, routes });
    const session = http2.connect(`http://127.0.0.1:${handle.port}`);
    const req = session.request({
      ':method': 'POST',
      ':path': '/guard.v1.Principals/GetAgentPrincipal',
      'content-type': 'application/json',
    });
    const status = await new Promise((resolve) => {
      req.on('response', (h) => resolve(h[':status']));
      req.end('{}');
    });
    session.close();
    expect(status).toBe(415);
  });

  it('refuses plaintext without the insecure dev opt-in', () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '');
    expect(() => startGrpcServer({ service: 'demo', port: 0, logger, routes })).toThrow(/TLS/);
  });

  it('refuses to start with the opt-in in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => startGrpcServer({ service: 'demo', port: 0, logger, routes })).toThrow(
      /MAGNET_INSECURE_DEV_AUTH/,
    );
  });

  it('logs the insecure warning once per process', async () => {
    const warn = vi.fn();
    const spy = { info: vi.fn(), warn } as unknown as typeof logger;
    const opts = { service: 'demo', port: 0, host: '127.0.0.1', logger: spy, routes };
    const first = await startGrpcServer(opts);
    const second = await startGrpcServer(opts);
    await first.close();
    handle = second;
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
