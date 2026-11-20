import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildClients } from './clients.js';

vi.mock('@magnet/service-kit', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createGrpcClient: vi.fn((service: { typeName: string }, opts: unknown) => ({ service, opts })),
}));

const { createGrpcClient } = await import('@magnet/service-kit');
const spy = vi.mocked(createGrpcClient);

let tls: { cert: string; key: string; ca: string };
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'clients-test-'));
  tls = { cert: join(dir, 'c.pem'), key: join(dir, 'k.pem'), ca: join(dir, 'ca.pem') };
  writeFileSync(tls.cert, 'CERT');
  writeFileSync(tls.key, 'KEY');
  writeFileSync(tls.ca, 'CA');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => spy.mockClear());

/**
 * Find the options passed for a service short name.
 * @param name - service name suffix.
 */
function optsFor(name: string): { baseUrl: string; tls?: Record<string, Buffer> } | undefined {
  const call = spy.mock.calls.find((c) => c[0].name === name);
  return call?.[1] as { baseUrl: string; tls?: Record<string, Buffer> } | undefined;
}

describe('buildClients', () => {
  it('builds only registry clients with just a registry', () => {
    const c = buildClients({ registry: 'http://r' });
    expect(c.userDirectory).toBeDefined();
    expect(c.agents).toBeDefined();
    expect([c.guard, c.channels, c.agentAdmin, c.models]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('builds guard only with guardUrl and tls', () => {
    const c = buildClients({ registry: 'http://r', guardUrl: 'https://g', tls });
    expect(c.guard).toBeDefined();
    const t = optsFor('PolicyGuard')?.tls;
    expect(t?.cert?.toString()).toBe('CERT');
    expect(t?.key?.toString()).toBe('KEY');
    expect(t?.ca?.toString()).toBe('CA');
    expect(buildClients({ registry: 'http://r', guardUrl: 'https://g' }).guard).toBeUndefined();
  });

  it('builds channels and agentAdmin against registryMtls', () => {
    const c = buildClients({ registry: 'http://r', registryMtls: 'https://m', tls });
    expect(c.channels).toBeDefined();
    expect(c.agentAdmin).toBeDefined();
    for (const name of ['ChannelLinks', 'AgentAdmin']) {
      expect(optsFor(name)?.baseUrl).toBe('https://m');
      expect(optsFor(name)?.tls?.ca?.toString()).toBe('CA');
    }
  });

  it('falls back to plaintext registry admin clients on REGISTRY_URL in dev', () => {
    for (const extra of [{}, { tls }]) {
      spy.mockClear();
      const c = buildClients({ registry: 'http://r', devPlaintextRegistryAdmin: true, ...extra });
      expect(c.channels).toBeDefined();
      expect(c.agentAdmin).toBeDefined();
      for (const name of ['ChannelLinks', 'AgentAdmin']) {
        expect(optsFor(name)).toEqual({ baseUrl: 'http://r' });
      }
    }
  });

  it('leaves registry admin clients undefined without mTLS when not in dev', () => {
    for (const extra of [{ devPlaintextRegistryAdmin: false }, {}]) {
      const c = buildClients({ registry: 'http://r', ...extra });
      expect([c.channels, c.agentAdmin]).toEqual([undefined, undefined]);
    }
  });

  it('prefers registry mTLS over the dev plaintext fallback', () => {
    for (const dev of [true, false]) {
      spy.mockClear();
      const c = buildClients({
        registry: 'http://r',
        registryMtls: 'https://m',
        tls,
        devPlaintextRegistryAdmin: dev,
      });
      expect(c.channels).toBeDefined();
      expect(c.agentAdmin).toBeDefined();
      for (const name of ['ChannelLinks', 'AgentAdmin']) {
        expect(optsFor(name)?.baseUrl).toBe('https://m');
        expect(optsFor(name)?.tls?.ca?.toString()).toBe('CA');
      }
    }
  });

  it('passes tls to models only for https', () => {
    buildClients({ registry: 'http://r', modelGatewayUrl: 'https://mg', tls });
    expect(optsFor('ModelGateway')?.tls?.cert?.toString()).toBe('CERT');
    spy.mockClear();
    buildClients({ registry: 'http://r', modelGatewayUrl: 'http://mg', tls });
    expect(optsFor('ModelGateway')).toEqual({ baseUrl: 'http://mg' });
    spy.mockClear();
    buildClients({ registry: 'http://r', modelGatewayUrl: 'https://mg' });
    expect(optsFor('ModelGateway')).toEqual({ baseUrl: 'https://mg' });
  });

  it('leaves models undefined without modelGatewayUrl', () => {
    expect(buildClients({ registry: 'http://r', tls }).models).toBeUndefined();
  });

  it('builds memoryAdmin only with a URL, with tls only for https', () => {
    expect(buildClients({ registry: 'http://r', tls }).memoryAdmin).toBeUndefined();
    buildClients({ registry: 'http://r', memoryEngineUrl: 'https://me', tls });
    expect(optsFor('MemoryAdmin')?.tls?.cert?.toString()).toBe('CERT');
    spy.mockClear();
    buildClients({ registry: 'http://r', memoryEngineUrl: 'http://me', tls });
    expect(optsFor('MemoryAdmin')).toEqual({ baseUrl: 'http://me' });
  });

  it('builds knowledgeAdmin only with a URL, with tls only for https', () => {
    expect(buildClients({ registry: 'http://r', tls }).knowledgeAdmin).toBeUndefined();
    buildClients({ registry: 'http://r', memoryEngineUrl: 'https://me', tls });
    expect(optsFor('KnowledgeAdmin')?.tls?.cert?.toString()).toBe('CERT');
    spy.mockClear();
    buildClients({ registry: 'http://r', memoryEngineUrl: 'http://me', tls });
    expect(optsFor('KnowledgeAdmin')).toEqual({ baseUrl: 'http://me' });
  });

  it('builds connectionCredentials only with a URL, with tls only for https', () => {
    expect(buildClients({ registry: 'http://r', tls }).connectionCredentials).toBeUndefined();
    buildClients({ registry: 'http://r', oauthBrokerUrl: 'https://ob', tls });
    expect(optsFor('ConnectionCredentials')?.tls?.cert?.toString()).toBe('CERT');
    spy.mockClear();
    buildClients({ registry: 'http://r', oauthBrokerUrl: 'http://ob', tls });
    expect(optsFor('ConnectionCredentials')).toEqual({ baseUrl: 'http://ob' });
  });

  it('still passes tls to guard, channels and agentAdmin for an http URL', () => {
    buildClients({ registry: 'http://r', guardUrl: 'http://g', registryMtls: 'http://m', tls });
    for (const name of ['PolicyGuard', 'ChannelLinks', 'AgentAdmin']) {
      expect(optsFor(name)?.tls?.cert?.toString()).toBe('CERT');
    }
  });

  it('builds the computer client over https with tls', () => {
    const c = buildClients({ registry: 'http://r', computerUrl: 'https://cr', tls });
    expect(c.computer).toBeDefined();
    expect(optsFor('Computer')?.baseUrl).toBe('https://cr');
    expect(optsFor('Computer')?.tls?.ca?.toString()).toBe('CA');
  });

  it('refuses a plaintext computer URL without the dev flag', () => {
    expect(() => buildClients({ registry: 'http://r', computerUrl: 'http://cr', tls })).toThrow(
      /COMPUTER_URL must be https/,
    );
  });

  it('refuses an https computer URL without tls', () => {
    expect(() => buildClients({ registry: 'http://r', computerUrl: 'https://cr' })).toThrow(
      /COMPUTER_URL must be https/,
    );
  });

  it('builds a plaintext computer client with the dev flag', () => {
    const c = buildClients({
      registry: 'http://r',
      computerUrl: 'http://cr',
      devPlaintextComputer: true,
    });
    expect(c.computer).toBeDefined();
    expect(optsFor('Computer')).toEqual({ baseUrl: 'http://cr' });
  });

  it('builds a plaintext computer client for an http URL with tls and the dev flag', () => {
    const c = buildClients({
      registry: 'http://r',
      computerUrl: 'http://cr',
      tls,
      devPlaintextComputer: true,
    });
    expect(c.computer).toBeDefined();
    expect(optsFor('Computer')).toEqual({ baseUrl: 'http://cr' });
  });

  it('keeps mTLS for an https URL with tls and the dev flag', () => {
    const c = buildClients({
      registry: 'http://r',
      computerUrl: 'https://cr',
      tls,
      devPlaintextComputer: true,
    });
    expect(c.computer).toBeDefined();
    expect(optsFor('Computer')?.baseUrl).toBe('https://cr');
    expect(optsFor('Computer')?.tls?.ca?.toString()).toBe('CA');
  });

  it('builds a computer client without mTLS for an https URL without tls and the dev flag', () => {
    const c = buildClients({
      registry: 'http://r',
      computerUrl: 'https://cr',
      devPlaintextComputer: true,
    });
    expect(c.computer).toBeDefined();
    expect(optsFor('Computer')).toEqual({ baseUrl: 'https://cr' });
  });

  it('leaves computer undefined without computerUrl', () => {
    expect(buildClients({ registry: 'http://r', tls }).computer).toBeUndefined();
  });

  it('uses mTLS for UserDirectory and Agents when the registry URL is https', () => {
    buildClients({ registry: 'https://r', tls });
    for (const name of ['UserDirectory', 'Agents']) {
      expect(optsFor(name)?.baseUrl).toBe('https://r');
      expect(optsFor(name)?.tls?.cert?.toString()).toBe('CERT');
      expect(optsFor(name)?.tls?.ca?.toString()).toBe('CA');
    }
  });

  it('prefers registryMtls for UserDirectory and Agents', () => {
    buildClients({ registry: 'http://r', registryMtls: 'https://m', tls });
    for (const name of ['UserDirectory', 'Agents']) {
      expect(optsFor(name)?.baseUrl).toBe('https://m');
      expect(optsFor(name)?.tls?.key?.toString()).toBe('KEY');
    }
  });

  it('keeps UserDirectory and Agents plaintext for an http registry URL', () => {
    buildClients({ registry: 'http://r', tls });
    for (const name of ['UserDirectory', 'Agents']) {
      expect(optsFor(name)).toEqual({ baseUrl: 'http://r' });
    }
  });

  describe('in production', () => {
    beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));
    afterEach(() => vi.unstubAllEnvs());

    it('refuses a plaintext registry URL', () => {
      expect(() => buildClients({ registry: 'http://r', tls })).toThrow(
        /must be https:\/\/ with GUARD_TLS/,
      );
    });

    it('refuses an https registry URL without tls', () => {
      expect(() => buildClients({ registry: 'https://r' })).toThrow(
        /must be https:\/\/ with GUARD_TLS/,
      );
    });

    it('accepts an https registry URL with tls', () => {
      expect(() => buildClients({ registry: 'https://r', tls })).not.toThrow();
    });
  });

  it('reads tls files lazily, only when an mTLS client is built', () => {
    const missing = { cert: join(dir, 'no-c'), key: join(dir, 'no-k'), ca: join(dir, 'no-ca') };
    expect(() => buildClients({ registry: 'http://r', tls: missing })).not.toThrow();
    expect(() =>
      buildClients({ registry: 'http://r', modelGatewayUrl: 'http://mg', tls: missing }),
    ).not.toThrow();
  });
});
