import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  partialTemporalTls,
  readTemporalTls,
  refineTemporalTls,
  temporalConnectOptions,
  temporalTlsShape,
} from './temporal-tls.js';

const schema = z
  .object({ TEMPORAL_ADDRESS: z.string().default('localhost:7233'), ...temporalTlsShape })
  .superRefine(refineTemporalTls);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function files(): { cert: string; key: string; ca: string } {
  const dir = mkdtempSync(join(tmpdir(), 'temporal-tls-'));
  dirs.push(dir);
  const out = { cert: join(dir, 'c.crt'), key: join(dir, 'c.key'), ca: join(dir, 'ca.pem') };
  writeFileSync(out.cert, 'CERT');
  writeFileSync(out.key, 'KEY');
  writeFileSync(out.ca, 'CA');
  return out;
}

describe('Temporal client TLS config (#906)', () => {
  it('is plaintext (undefined) when nothing is set, empty values included', () => {
    expect(readTemporalTls(schema.parse({}))).toBeUndefined();
    const empty = schema.parse({
      TEMPORAL_TLS_CERT: '',
      TEMPORAL_TLS_KEY: '',
      TEMPORAL_TLS_CA: '',
      TEMPORAL_TLS_SERVER_NAME: '',
    });
    expect(readTemporalTls(empty)).toBeUndefined();
    expect(temporalConnectOptions(empty)).toEqual({ address: 'localhost:7233' });
  });

  it('reads the three files and the server name override', () => {
    const f = files();
    const cfg = schema.parse({
      TEMPORAL_ADDRESS: 'temporal-frontend:7233',
      TEMPORAL_TLS_CERT: f.cert,
      TEMPORAL_TLS_KEY: f.key,
      TEMPORAL_TLS_CA: f.ca,
      TEMPORAL_TLS_SERVER_NAME: 'temporal-frontend',
    });
    const opts = temporalConnectOptions(cfg);
    expect(opts.address).toBe('temporal-frontend:7233');
    expect(opts.tls?.serverRootCACertificate.toString()).toBe('CA');
    expect(opts.tls?.clientCertPair.crt.toString()).toBe('CERT');
    expect(opts.tls?.clientCertPair.key.toString()).toBe('KEY');
    expect(opts.tls?.serverNameOverride).toBe('temporal-frontend');
  });

  it('omits serverNameOverride when it is unset', () => {
    const f = files();
    const cfg = schema.parse({
      TEMPORAL_TLS_CERT: f.cert,
      TEMPORAL_TLS_KEY: f.key,
      TEMPORAL_TLS_CA: f.ca,
    });
    expect(readTemporalTls(cfg)).not.toHaveProperty('serverNameOverride');
  });

  it('refuses a partial set in every environment, naming the missing keys', () => {
    const res = schema.safeParse({ TEMPORAL_TLS_CERT: 'c' });
    expect(res.success).toBe(false);
    expect(partialTemporalTls({ TEMPORAL_TLS_CERT: 'c' })).toEqual([
      'TEMPORAL_TLS_KEY',
      'TEMPORAL_TLS_CA',
    ]);
    expect(partialTemporalTls({})).toEqual([]);
  });

  it('refuses a server name without the certificate files', () => {
    expect(schema.safeParse({ TEMPORAL_TLS_SERVER_NAME: 'x' }).success).toBe(false);
  });

  it('throws when a configured file is missing, never falling back to plaintext', () => {
    const cfg = schema.parse({
      TEMPORAL_TLS_CERT: '/nonexistent/c.crt',
      TEMPORAL_TLS_KEY: '/nonexistent/c.key',
      TEMPORAL_TLS_CA: '/nonexistent/ca.pem',
    });
    expect(() => temporalConnectOptions(cfg)).toThrow(/ENOENT/);
  });
});
