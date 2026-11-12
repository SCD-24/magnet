import { readFileSync } from 'node:fs';
import { Code } from '@connectrpc/connect';
import { MessageRole, ModelGateway, TaskClass } from '@magnet/guard-proto';
import { createGrpcClient, createLogger, spiffeId, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { registerModelGateway } from './generate.js';

const FIXTURES = '../../../packages/service-kit/src/__fixtures__/';
const fx = (name: string): Buffer => readFileSync(new URL(`${FIXTURES}${name}`, import.meta.url));
const logger = createLogger('model-gateway', 'info', { write: () => undefined });
const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

let handle: GrpcServer | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

function deps(over: Partial<GenerateDeps> = {}): GenerateDeps {
  return {
    store: { getConnection: vi.fn(async () => undefined) },
    adapters: {},
    oauth: {},
    subscriptionProviders: [],
    defaults: { frontier: [], cheap: [] },
    allowlist: new Set<string>(),
    sleep: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn: vi.fn() },
    ...over,
  } as unknown as GenerateDeps;
}

async function serve(d: GenerateDeps): Promise<number> {
  const tls = { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') };
  handle = await startGrpcServer({
    service: 'model-gateway',
    port: 0,
    host: '127.0.0.1',
    logger,
    routes: (router) => registerModelGateway(router, d),
    tls,
  });
  return handle.port;
}

const clientAs = (port: number, who: string) =>
  createGrpcClient(ModelGateway, {
    baseUrl: `https://localhost:${port}`,
    tls: { cert: fx(`test-${who}.crt`), key: fx(`test-${who}.key`), ca: fx('test-ca.crt') },
  });

const generateReq = {
  userId: ID,
  agentId: ID,
  taskClass: TaskClass.COORDINATOR,
  system: 'sys',
  messages: [{ role: MessageRole.USER, text: 'hi' }],
};

describe('ModelGateway over mTLS', () => {
  it('serves the allowed SPIFFE id and rejects another cert', async () => {
    const allowed = [spiffeId('allowed')];
    const port = await serve(deps({ callers: { listModels: allowed } }));
    const ok = await clientAs(port, 'allowed').listModels({ userId: ID });
    expect(ok.models).toEqual([]);
    const denied = clientAs(port, 'other').listModels({ userId: ID });
    await expect(denied).rejects.toMatchObject({ code: Code.PermissionDenied });
  });

  it('applies the default per-RPC allowlist: a cert that is not agent-worker cannot Generate', async () => {
    const getConnection = vi.fn(async () => undefined);
    const port = await serve(
      deps({ store: { getConnection } as unknown as GenerateDeps['store'] }),
    );
    const denied = clientAs(port, 'allowed').generate(generateReq);
    await expect(denied).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(getConnection).not.toHaveBeenCalled();
  });

  it('refuses a plaintext client against the TLS server', async () => {
    const port = await serve(deps());
    const plain = createGrpcClient(ModelGateway, { baseUrl: `http://127.0.0.1:${port}` });
    await expect(plain.listModels({ userId: ID })).rejects.toThrow();
  });
});
