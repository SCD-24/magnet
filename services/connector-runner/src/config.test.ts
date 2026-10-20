import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';

describe('connector-runner config', () => {
  it('defaults EGRESS_PROXY_URL to the egress proxy default port', () => {
    expect(configSchema.parse({}).EGRESS_PROXY_URL).toBe('http://127.0.0.1:4212');
  });

  it('defaults HTTP_TOOL_IDS to http and parses comma-separated lists', () => {
    expect(configSchema.parse({}).HTTP_TOOL_IDS).toEqual(['http']);
    expect(configSchema.parse({ HTTP_TOOL_IDS: ' a, b ,,c' }).HTTP_TOOL_IDS).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('rejects an https EGRESS_PROXY_URL', () => {
    expect(configSchema.safeParse({ EGRESS_PROXY_URL: 'https://127.0.0.1:4212' }).success).toBe(
      false,
    );
  });

  it('parses EGRESS_UPSTREAM_TIMEOUT_MS as an optional positive integer', () => {
    expect(
      configSchema.parse({ EGRESS_UPSTREAM_TIMEOUT_MS: '30000' }).EGRESS_UPSTREAM_TIMEOUT_MS,
    ).toBe(30000);
    expect(configSchema.parse({ EGRESS_UPSTREAM_TIMEOUT_MS: '' }).EGRESS_UPSTREAM_TIMEOUT_MS).toBe(
      undefined,
    );
    expect(configSchema.parse({}).EGRESS_UPSTREAM_TIMEOUT_MS).toBeUndefined();
    expect(configSchema.safeParse({ EGRESS_UPSTREAM_TIMEOUT_MS: '0' }).success).toBe(false);
    expect(configSchema.safeParse({ EGRESS_UPSTREAM_TIMEOUT_MS: 'abc' }).success).toBe(false);
  });

  it('requires all three TLS paths or none', () => {
    expect(configSchema.safeParse({ GRPC_TLS_CERT: '/c.pem' }).success).toBe(false);
    const all = { GRPC_TLS_CERT: '/c', GRPC_TLS_KEY: '/k', GRPC_TLS_CA: '/a' };
    expect(configSchema.safeParse(all).success).toBe(true);
  });
});
