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
import { createModelClient, resultStore, start } from './main.js';

vi.mock('@magnet/service-kit', async (importActual) => {
  const actual = await importActual<typeof import('@magnet/service-kit')>();
  return { ...actual, createGrpcClient: vi.fn(actual.createGrpcClient) };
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
});

const tlsEnv = (who: string) => ({
  MODEL_GATEWAY_TLS_CERT: fxPath(`test-${who}.crt`),
  MODEL_GATEWAY_TLS_KEY: fxPath(`test-${who}.key`),
  MODEL_GATEWAY_TLS_CA: fxPath('test-ca.crt'),
});

describe('agent-worker', () => {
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
      expect(await ok.json()).toEqual({ status: 'ok', service: 'agent-worker' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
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
