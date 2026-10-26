import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { UserDirectory } from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import { start, userDirectoryClient } from './main.js';

vi.mock('@magnet/service-kit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@magnet/service-kit')>();
  return { ...actual, createGrpcClient: vi.fn(actual.createGrpcClient) };
});

const fx = (name: string): string =>
  fileURLToPath(new URL(`../../../packages/service-kit/src/__fixtures__/${name}`, import.meta.url));
const TLS = {
  CHANNEL_TLS_CERT: fx('test-server.crt'),
  CHANNEL_TLS_KEY: fx('test-server.key'),
  CHANNEL_TLS_CA: fx('test-ca.crt'),
};

describe('event-ingestion', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start({ PORT: 0, CHANNEL_PORT: 0, LOG_LEVEL: 'silent' });
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'event-ingestion' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});

describe('userDirectoryClient', () => {
  beforeEach(() => {
    vi.mocked(createGrpcClient).mockClear();
  });

  it('presents the channel workload certificate to an https REGISTRY_URL', () => {
    userDirectoryClient('https://registry:9443', TLS);
    expect(createGrpcClient).toHaveBeenCalledWith(UserDirectory, {
      baseUrl: 'https://registry:9443',
      tls: {
        cert: readFileSync(fx('test-server.crt')),
        key: readFileSync(fx('test-server.key')),
        ca: readFileSync(fx('test-ca.crt')),
      },
    });
  });

  it('stays plaintext for an http REGISTRY_URL', () => {
    userDirectoryClient('http://registry:9090', TLS);
    expect(createGrpcClient).toHaveBeenCalledWith(UserDirectory, {
      baseUrl: 'http://registry:9090',
    });
  });
});
