import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRetrievalClient } from './client.js';

const createGrpcClient = vi.hoisted(() =>
  vi.fn<(service: unknown, options: unknown) => object>(() => ({})),
);
vi.mock('@magnet/service-kit', () => ({ createGrpcClient }));
vi.mock('node:fs', () => ({ readFileSync: (path: string) => Buffer.from(`read:${path}`) }));

const trio = {
  MEMORY_ENGINE_TLS_CERT: '/tls/cert',
  MEMORY_ENGINE_TLS_KEY: '/tls/key',
  MEMORY_ENGINE_TLS_CA: '/tls/ca',
};

describe('createRetrievalClient', () => {
  beforeEach(() => {
    createGrpcClient.mockClear();
  });

  it('builds no client without an address', () => {
    expect(createRetrievalClient({})).toBeUndefined();
    expect(createGrpcClient).not.toHaveBeenCalled();
  });

  it('speaks plaintext to an http:// address', () => {
    expect(createRetrievalClient({ MEMORY_ENGINE_URL: 'http://memory:4050' })).toBeDefined();
    expect(createGrpcClient.mock.calls[0]?.[1]).toEqual({ baseUrl: 'http://memory:4050' });
  });

  it('presents the mTLS trio to an https:// address', () => {
    createRetrievalClient({ MEMORY_ENGINE_URL: 'https://memory:4050', ...trio });
    expect(createGrpcClient.mock.calls[0]?.[1]).toEqual({
      baseUrl: 'https://memory:4050',
      tls: {
        cert: Buffer.from('read:/tls/cert'),
        key: Buffer.from('read:/tls/key'),
        ca: Buffer.from('read:/tls/ca'),
      },
    });
  });

  it('refuses an https:// address without the mTLS trio', () => {
    expect(() => createRetrievalClient({ MEMORY_ENGINE_URL: 'https://memory:4050' })).toThrow(
      'MEMORY_ENGINE_TLS_*',
    );
  });
});
