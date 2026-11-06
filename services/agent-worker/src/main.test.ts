import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ModelGateway } from '@magnet/guard-proto';
import {
  createGrpcClient,
  createLogger,
  peerSpiffeId,
  spiffeId,
  startGrpcServer,
} from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from './config.js';
import { createAgentGuardClients, createSpireAgentGuardClients } from './guard/client.js';
import { createSpireSvidSource } from './guard/spire-svids.js';
import { createModelClient, idleReason, resultStore, start } from './main.js';
import { createRoutinesClient } from './routines/client.js';

const temporal = vi.hoisted(() => ({ close: vi.fn(async () => undefined), shutdown: vi.fn() }));

vi.mock('@temporalio/worker', () => ({
  NativeConnection: { connect: vi.fn(async () => ({ close: temporal.close })) },
  Worker: {
    create: vi.fn(async () => {
      let stop: () => void = () => undefined;
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      return {
        run: () => stopped,
        shutdown: () => {
          temporal.shutdown();
          stop();
        },
      };
    }),
  },
}));

vi.mock('@magnet/db', async (importActual) => {
  const actual = await importActual<typeof import('@magnet/db')>();
  return { ...actual, createPool: vi.fn(() => ({ end: vi.fn(async () => undefined) })) };
});

vi.mock('@magnet/service-kit', async (importActual) => {
  const actual = await importActual<typeof import('@magnet/service-kit')>();
  return { ...actual, createGrpcClient: vi.fn(actual.createGrpcClient) };
});

const spire = vi.hoisted(() => ({ close: vi.fn() }));

vi.mock('./guard/spire-svids.js', async (importActual) => {
  const actual = await importActual<typeof import('./guard/spire-svids.js')>();
  return {
    ...actual,
    spireAdminTransport: vi.fn(() => ({})),
    createSpireSvidSource: vi.fn(() => ({ svidFor: vi.fn(), close: spire.close })),
  };
});

vi.mock('./guard/client.js', async (importActual) => {
  const actual = await importActual<typeof import('./guard/client.js')>();
  return {
    ...actual,
    createAgentGuardClients: vi.fn(actual.createAgentGuardClients),
    createSpireAgentGuardClients: vi.fn(actual.createSpireAgentGuardClients),
  };
});

vi.mock('./routines/client.js', async (importActual) => {
  const actual = await importActual<typeof import('./routines/client.js')>();
  return { ...actual, createRoutinesClient: vi.fn(actual.createRoutinesClient) };
});

const FIXTURES = '../../../packages/service-kit/src/__fixtures__/';
const fxPath = (name: string): string =>
  fileURLToPath(new URL(`${FIXTURES}${name}`, import.meta.url));
const fx = (name: string): Buffer => readFileSync(fxPath(name));
const logger = createLogger('model-gateway', 'info', { write: () => undefined });

let server: GrpcServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.mocked(createGrpcClient).mockClear();
  vi.mocked(createAgentGuardClients).mockClear();
  vi.mocked(createSpireAgentGuardClients).mockClear();
  vi.mocked(createSpireSvidSource).mockClear();
  vi.mocked(createRoutinesClient).mockClear();
  spire.close.mockClear();
});

const tlsEnv = (who: string) => ({
  MODEL_GATEWAY_TLS_CERT: fxPath(`test-${who}.crt`),
  MODEL_GATEWAY_TLS_KEY: fxPath(`test-${who}.key`),
  MODEL_GATEWAY_TLS_CA: fxPath('test-ca.crt'),
});

function captureLogger(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const sink = { write: (line: string) => void lines.push(line) };
  return { logger: createLogger('agent-worker', 'info', sink), lines };
}

const base = { PORT: '0', LOG_LEVEL: 'silent' };
const DB_URL = 'postgres://user:db-secret@db:5432/magnet';
const GATEWAY_URL = 'http://model-gateway:4102';

describe('agent-worker', () => {
  it.each([
    ['both keys', {}, ['DATABASE_URL', 'MODEL_GATEWAY_URL']],
    ['DATABASE_URL', { MODEL_GATEWAY_URL: GATEWAY_URL }, ['DATABASE_URL']],
    ['MODEL_GATEWAY_URL', { DATABASE_URL: DB_URL }, ['MODEL_GATEWAY_URL']],
  ])(
    'never runs health-only silently when %s is unset: /healthz is 503 and an error names it',
    async (_label, env, missing) => {
      const { logger, lines } = captureLogger();
      const handle = await start(configSchema.parse({ ...base, ...env }), undefined, logger);
      try {
        const res = await fetch(`http://127.0.0.1:${String(handle.port)}/healthz`);
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({
          status: 'not_ready',
          service: 'agent-worker',
          reason: idleReason(missing),
        });
        const notFound = await fetch(`http://127.0.0.1:${String(handle.port)}/nope`);
        expect(notFound.status).toBe(404);
        const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
        const disabled = logged.filter((l) => l['event'] === 'worker.disabled');
        expect(disabled).toEqual([expect.objectContaining({ level: 50, missing })]);
        expect(lines.join('\n')).not.toContain('db-secret');
      } finally {
        await handle.close();
      }
    },
  );

  it('starts the worker and serves /healthz 200 when DATABASE_URL and MODEL_GATEWAY_URL are set', async () => {
    const { logger, lines } = captureLogger();
    const config = configSchema.parse({
      ...base,
      DATABASE_URL: DB_URL,
      MODEL_GATEWAY_URL: GATEWAY_URL,
    });
    const handle = await start(config, undefined, logger);
    try {
      const ok = await fetch(`http://127.0.0.1:${String(handle.port)}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'agent-worker' });
      expect(lines.join('\n')).not.toContain('worker.disabled');
    } finally {
      await handle.close();
    }
    expect(temporal.shutdown).toHaveBeenCalled();
  });
});

describe('guard resolver', () => {
  const guardEnv = {
    ...base,
    DATABASE_URL: DB_URL,
    MODEL_GATEWAY_URL: GATEWAY_URL,
    GUARD_URL: 'https://guard:4101',
    GUARD_TLS_CA: fxPath('test-ca.crt'),
  };

  it.each([
    ['with a Guard', { GUARD_TLS_DIR: '/guard-tls' }, 'no_agent_identity_yet'],
    ['without a Guard', { GUARD_URL: undefined, GUARD_TLS_CA: undefined }, 'guard_not_configured'],
  ])('logs at startup %s that the mode is unread, and starts', async (_name, env, reason) => {
    const { logger: captured, lines } = captureLogger();
    const config = configSchema.parse({ ...guardEnv, ...env });
    const handle = await start(config, undefined, captured);
    try {
      const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(logged.filter((l) => l['event'] === 'gate_mode.unread')).toEqual([
        expect.objectContaining({ reason, enforced: true }),
      ]);
    } finally {
      await handle.close();
    }
  });

  it('uses SPIRE SVIDs when SPIRE_AGENT_ADMIN_SOCKET is set and closes the streams on stop', async () => {
    const config = configSchema.parse({
      ...guardEnv,
      SPIRE_AGENT_ADMIN_SOCKET: '/run/spire/admin.sock',
    });
    const handle = await start(config, undefined, logger);
    expect(createSpireAgentGuardClients).toHaveBeenCalledTimes(1);
    expect(createAgentGuardClients).not.toHaveBeenCalled();
    expect(spire.close).not.toHaveBeenCalled();
    await handle.close();
    expect(spire.close).toHaveBeenCalledTimes(1);
  });

  it('uses the GUARD_TLS_DIR files when no SPIRE socket is set', async () => {
    const config = configSchema.parse({ ...guardEnv, GUARD_TLS_DIR: '/guard-tls' });
    const handle = await start(config, undefined, logger);
    try {
      expect(createAgentGuardClients).toHaveBeenCalledWith(
        expect.objectContaining({ dir: '/guard-tls' }),
      );
      expect(createSpireAgentGuardClients).not.toHaveBeenCalled();
      expect(createSpireSvidSource).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
    expect(spire.close).not.toHaveBeenCalled();
  });
});

describe('routines client', () => {
  const workerEnv = { ...base, DATABASE_URL: DB_URL, MODEL_GATEWAY_URL: GATEWAY_URL };
  const ROUTINES_API_URL = 'https://platform-api:4001';

  it('is not created without ROUTINES_API_*', async () => {
    const handle = await start(configSchema.parse(workerEnv), undefined, logger);
    await handle.close();
    expect(createRoutinesClient).not.toHaveBeenCalled();
  });

  it('is created from ROUTINES_API_URL with the ROUTINES_API_TLS_* file contents', async () => {
    const config = configSchema.parse({
      ...workerEnv,
      ROUTINES_API_URL,
      ROUTINES_API_TLS_CERT: fxPath('test-allowed.crt'),
      ROUTINES_API_TLS_KEY: fxPath('test-allowed.key'),
      ROUTINES_API_TLS_CA: fxPath('test-ca.crt'),
    });
    const handle = await start(config, undefined, logger);
    await handle.close();
    expect(createRoutinesClient).toHaveBeenCalledWith({
      url: ROUTINES_API_URL,
      tls: { cert: fx('test-allowed.crt'), key: fx('test-allowed.key'), ca: fx('test-ca.crt') },
    });
  });
});

describe('createModelClient', () => {
  it('creates a plaintext client without MODEL_GATEWAY_TLS_*', () => {
    const config = configSchema.parse({ MODEL_GATEWAY_URL: 'http://model-gateway:4102' });
    createModelClient(config, 'http://model-gateway:4102');
    expect(createGrpcClient).toHaveBeenCalledWith(ModelGateway, {
      baseUrl: 'http://model-gateway:4102',
    });
  });

  it('passes the client certificate to createGrpcClient when configured', () => {
    const config = configSchema.parse({
      MODEL_GATEWAY_URL: 'https://model-gateway:4102',
      ...tlsEnv('allowed'),
    });
    createModelClient(config, 'https://model-gateway:4102');
    expect(createGrpcClient).toHaveBeenCalledWith(ModelGateway, {
      baseUrl: 'https://model-gateway:4102',
      tls: { cert: fx('test-allowed.crt'), key: fx('test-allowed.key'), ca: fx('test-ca.crt') },
    });
  });

  it('presents its certificate to an mTLS server (round trip)', async () => {
    const tls = { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') };
    server = await startGrpcServer({
      service: 'model-gateway',
      port: 0,
      host: '127.0.0.1',
      logger,
      tls,
      routes: (router) => {
        router.service(ModelGateway, {
          listModels: (_req, ctx) => {
            const peer = ctx.values.get(peerSpiffeId);
            return { models: [], degraded: peer === spiffeId('allowed') };
          },
        });
      },
    });
    const baseUrl = `https://localhost:${server.port}`;
    const config = configSchema.parse({ MODEL_GATEWAY_URL: baseUrl, ...tlsEnv('allowed') });
    const res = await createModelClient(config, baseUrl).listModels({ userId: 'u' });
    expect(res.degraded).toBe(true);
    const noCert = configSchema.parse({ MODEL_GATEWAY_URL: baseUrl });
    const plain = createModelClient(noCert, baseUrl.replace('https', 'http'));
    await expect(plain.listModels({ userId: 'u' })).rejects.toThrow();
  });
});

describe('resultStore', () => {
  it('is absent without SHARED_FILES_S3_*', () => {
    expect(resultStore(configSchema.parse({}))).toEqual({});
  });

  it('keeps oversized checkpoint results in the shared-files bucket when configured', () => {
    const config = configSchema.parse({
      SHARED_FILES_S3_ENDPOINT: 'http://minio:9000',
      SHARED_FILES_S3_ACCESS_KEY: 'ak',
      SHARED_FILES_S3_SECRET_KEY: 'sk',
    });
    expect(resultStore(config).resultStore).toBeDefined();
  });
});
