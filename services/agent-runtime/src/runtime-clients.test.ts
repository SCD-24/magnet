import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agents, Computer, MemoryContext, Retrieval } from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from './config.js';
import { computerClient, grpcClients } from './runtime-clients.js';
import type { RuntimeConfig } from './runtime-clients.js';

/** A valid TEMPORAL_PAYLOAD_KEY: 32 zero bytes, a test key only. */
const PAYLOAD_KEY = 'k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

vi.mock('@magnet/service-kit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magnet/service-kit')>()),
  createGrpcClient: vi.fn(() => ({ resolveHandle: vi.fn() })),
}));

const dir = mkdtempSync(join(tmpdir(), 'runtime-clients-'));
const [cert, key, ca] = ['cert.pem', 'key.pem', 'ca.pem'].map((name) => {
  const path = join(dir, name);
  writeFileSync(path, 'placeholder');
  return path;
});
const logger = { warn: vi.fn(), info: vi.fn() } as unknown as Logger;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.mocked(createGrpcClient).mockClear();
});

function build(registry: string, memory: string, withTls = true) {
  const tls = withTls ? { RUNTIME_TLS_CERT: cert, RUNTIME_TLS_KEY: key, RUNTIME_TLS_CA: ca } : {};
  const config = { REGISTRY_URL: registry, MEMORY_ENGINE_URL: memory, ...tls } as RuntimeConfig;
  return grpcClients(config, logger, {});
}

function optionsFor(service: unknown) {
  const call = vi.mocked(createGrpcClient).mock.calls.find(([s]) => s === service);
  return call?.[1];
}

describe('grpcClients Agents and MemoryContext transport', () => {
  it('uses mTLS for https registry and memory-engine URLs', () => {
    build('https://registry:4001', 'https://memory-engine:4002');
    expect(optionsFor(Agents)?.tls).toMatchObject({ cert: expect.any(Buffer) });
    expect(optionsFor(MemoryContext)?.tls).toMatchObject({ key: expect.any(Buffer) });
  });

  it('stays plaintext for http URLs even when the TLS trio is set', () => {
    build('http://registry:4001', 'http://memory-engine:4002');
    expect(optionsFor(Agents)?.tls).toBeUndefined();
    expect(optionsFor(MemoryContext)?.tls).toBeUndefined();
  });

  it('builds the Retrieval client on the memory-engine address and its transport', () => {
    build('https://registry:4001', 'https://memory-engine:4002');
    expect(optionsFor(Retrieval)).toMatchObject({ baseUrl: 'https://memory-engine:4002' });
    expect(optionsFor(Retrieval)?.tls).toMatchObject({ key: expect.any(Buffer) });
    vi.mocked(createGrpcClient).mockClear();
    build('http://registry:4001', 'http://memory-engine:4002');
    expect(optionsFor(Retrieval)).toEqual({ baseUrl: 'http://memory-engine:4002' });
  });

  it('refuses an https URL when the TLS trio is unset', () => {
    expect(() => build('https://registry:4001', 'http://memory-engine:4002', false)).toThrow(
      /RUNTIME_TLS_CERT/,
    );
  });
});

describe('computerClient', () => {
  const tls = { RUNTIME_TLS_CERT: cert, RUNTIME_TLS_KEY: key, RUNTIME_TLS_CA: ca };
  const cfg = (extra: object) => ({ ...extra }) as RuntimeConfig;

  it('is absent without COMPUTER_URL', () => {
    expect(computerClient(cfg(tls))).toBeUndefined();
  });

  it('uses mTLS for an https URL', () => {
    computerClient(cfg({ ...tls, COMPUTER_URL: 'https://computer-runtime:4241' }));
    expect(optionsFor(Computer)?.tls).toMatchObject({ cert: expect.any(Buffer) });
  });

  it('is absent for an https URL without the TLS trio (placement then reads unknown)', () => {
    expect(computerClient(cfg({ COMPUTER_URL: 'https://computer-runtime:4241' }))).toBeUndefined();
  });
});

describe('production config refuses plaintext peers', () => {
  const prod = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://db',
    REGISTRY_URL: 'https://registry:4001',
    MEMORY_ENGINE_URL: 'https://memory-engine:4002',
    TOOL_REGISTRY_URL: 'https://tools:4003',
    RUNTIME_TLS_CERT: cert,
    RUNTIME_TLS_KEY: key,
    RUNTIME_TLS_CA: ca,
    TEMPORAL_PAYLOAD_KEY: PAYLOAD_KEY,
  };

  it('accepts https peers', () => {
    expect(configSchema.safeParse(prod).success).toBe(true);
  });

  it.each(
    ['REGISTRY_URL', 'MEMORY_ENGINE_URL'].flatMap((name) =>
      ['http://peer:1', 'HTTP://peer:1', 'peer:1'].map((url) => [name, url]),
    ),
  )('rejects %s=%s (anything but https://)', (name, url) => {
    const result = configSchema.safeParse({ ...prod, [name]: url });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(name);
  });

  it('allows http peers outside production', () => {
    const env = { ...prod, NODE_ENV: 'development', REGISTRY_URL: 'http://registry:4001' };
    expect(configSchema.safeParse(env).success).toBe(true);
  });
});
