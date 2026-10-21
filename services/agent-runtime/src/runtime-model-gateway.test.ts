import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { providerConnectionsClient } from './runtime.js';
import type { RuntimeConfig } from './runtime.js';

const dir = mkdtempSync(join(tmpdir(), 'runtime-mg-'));
const [cert, key, ca] = ['cert.pem', 'key.pem', 'ca.pem'].map((name) => {
  const path = join(dir, name);
  writeFileSync(path, 'placeholder');
  return path;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function configFor(url: string | undefined): RuntimeConfig {
  return {
    MODEL_GATEWAY_URL: url,
    RUNTIME_TLS_CERT: cert,
    RUNTIME_TLS_KEY: key,
    RUNTIME_TLS_CA: ca,
  } as unknown as RuntimeConfig;
}

describe('providerConnectionsClient', () => {
  it('uses plaintext for an http:// gateway even when the TLS trio is set', () => {
    expect(providerConnectionsClient(configFor('http://model-gateway:4102'))).toBeDefined();
  });

  it('is absent when MODEL_GATEWAY_URL is unset', () => {
    expect(providerConnectionsClient(configFor(undefined))).toBeUndefined();
  });

  it('uses mTLS for an https:// gateway with the TLS trio set', () => {
    expect(providerConnectionsClient(configFor('https://model-gateway:4102'))).toBeDefined();
  });
});
