import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError, createClient, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { Principals } from '@magnet/guard-proto';
import { createLogger } from './logger.js';
import { firstSpiffeUri, peerSpiffeId, requireCaller, spiffeId, startGrpcServer } from './grpc.js';
import type { GrpcServer } from './grpc.js';

const fx = (name: string): Buffer =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));
const logger = createLogger('demo', 'info', { write: () => undefined });

let handle: GrpcServer | undefined;
beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.unstubAllEnvs();
});

const routes: Parameters<typeof startGrpcServer>[0]['routes'] = (router) => {
  router.service(Principals, {
    getAgentPrincipal: (req, ctx) => {
      requireCaller(ctx, [spiffeId('allowed')]);
      return { agentId: req.agentId, userId: req.userId, status: 'active' };
    },
  });
};

const ctxWith = (peer: string | undefined): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;

function mtlsClient(port: number, who: string) {
  const transport = createGrpcTransport({
    baseUrl: `https://localhost:${port}`,
    nodeOptions: { ca: fx('test-ca.crt'), cert: fx(`test-${who}.crt`), key: fx(`test-${who}.key`) },
  });
  return createClient(Principals, transport);
}

describe('requireCaller', () => {
  it('allows by mTLS SPIFFE id and denies others', async () => {
    const tls = { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') };
    handle = await startGrpcServer({
      service: 'demo',
      port: 0,
      host: '127.0.0.1',
      logger,
      routes,
      tls,
    });
    const req = { userId: 'u1', agentId: 'a1' };
    const ok = await mtlsClient(handle.port, 'allowed').getAgentPrincipal(req);
    expect(ok.agentId).toBe('a1');
    const denied = mtlsClient(handle.port, 'other').getAgentPrincipal(req);
    await expect(denied).rejects.toMatchObject({ code: Code.PermissionDenied });
  });

  it('is a no-op on plaintext with the insecure dev opt-in', async () => {
    handle = await startGrpcServer({ service: 'demo', port: 0, host: '127.0.0.1', logger, routes });
    const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${handle.port}` });
    const res = await createClient(Principals, transport).getAgentPrincipal({ agentId: 'a1' });
    expect(res.agentId).toBe('a1');
  });

  it('throws PermissionDenied without a peer when the opt-in is off', () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '');
    expect(() => requireCaller(ctxWith(undefined), [spiffeId('a')])).toThrow(ConnectError);
    expect(() => requireCaller(ctxWith(undefined), [spiffeId('a')])).toThrow(/caller_not_allowed/);
  });

  it('throws PermissionDenied without a peer in production even with the opt-in', () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => requireCaller(ctxWith(undefined), [spiffeId('a')])).toThrow(ConnectError);
    expect(() => requireCaller(ctxWith(undefined), [spiffeId('a')])).toThrow(/caller_not_allowed/);
    try {
      requireCaller(ctxWith(undefined), [spiffeId('a')]);
    } catch (err) {
      expect(ConnectError.from(err).code).toBe(Code.PermissionDenied);
    }
  });

  it('throws for a peer not in the allow list', () => {
    expect(() => requireCaller(ctxWith(spiffeId('x')), [spiffeId('a')])).toThrow(
      /caller_not_allowed/,
    );
  });
});

describe('spiffeId', () => {
  it('builds ids in the magnet.local trust domain', () => {
    expect(spiffeId('x')).toBe('spiffe://magnet.local/x');
  });
});

describe('firstSpiffeUri', () => {
  it('picks the first spiffe URI SAN', () => {
    const san =
      'DNS:localhost, URI:https://x, URI:spiffe://magnet.local/a, URI:spiffe://magnet.local/b';
    expect(firstSpiffeUri(san)).toBe('spiffe://magnet.local/a');
  });

  it('does not split on commas inside a quoted SAN value', () => {
    const san = 'URI:"spiffe://evil/p,URI:spiffe://magnet.local/allowed,t"';
    expect(firstSpiffeUri(san)).toBe('spiffe://evil/p,URI:spiffe://magnet.local/allowed,t');
  });

  it('returns undefined without a SAN', () => {
    expect(firstSpiffeUri(undefined)).toBeUndefined();
    expect(firstSpiffeUri('DNS:localhost')).toBeUndefined();
  });
});
