import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import proto from '@temporalio/proto';
import {
  AesGcmPayloadCodec,
  ENCRYPTED_ENCODING,
  KEY_ID_METADATA,
  failureConverterPath,
  refineTemporalCodec,
  temporalClientDataConverter,
  temporalCodecShape,
  temporalWorkerDataConverter,
} from './temporal-codec.js';

const keyValue = (id = 'k1'): string => `${id}:${randomBytes(32).toString('base64')}`;

const schema = z
  .object({ NODE_ENV: z.string().optional(), ...temporalCodecShape })
  .superRefine(refineTemporalCodec);

const jsonPayload = (text: string) => ({
  metadata: { encoding: Buffer.from('json/plain') },
  data: Buffer.from(text),
});

describe('AesGcmPayloadCodec (#906)', () => {
  it('round-trips a payload and hides the plaintext and the original encoding', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const [enc] = await codec.encode([jsonPayload('{"userText":"secret plan"}')]);
    expect(Buffer.from(enc?.metadata?.['encoding'] ?? []).toString()).toBe(ENCRYPTED_ENCODING);
    expect(Buffer.from(enc?.metadata?.[KEY_ID_METADATA] ?? []).toString()).toBe('k1');
    expect(Buffer.from(enc?.data ?? []).toString('latin1')).not.toContain('secret plan');
    expect(Object.keys(enc?.metadata ?? {}).sort()).toEqual(['encoding', 'encryption-key-id']);
    const [dec] = await codec.decode([enc ?? {}]);
    expect(Buffer.from(dec?.metadata?.['encoding'] ?? []).toString()).toBe('json/plain');
    expect(Buffer.from(dec?.data ?? []).toString()).toBe('{"userText":"secret plan"}');
  });

  it('uses a fresh IV per payload', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const [a, b] = await codec.encode([jsonPayload('x'), jsonPayload('x')]);
    expect(Buffer.from(a?.data ?? []).equals(Buffer.from(b?.data ?? []))).toBe(false);
  });

  it('passes plaintext payloads through decode unchanged (old history, policy-guard signals)', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const plain = jsonPayload('{"approvalId":"A","approved":true}');
    expect(await codec.decode([plain])).toEqual([plain]);
    const noMetadata = { data: Buffer.from('x') };
    expect(await codec.decode([noMetadata])).toEqual([noMetadata]);
  });

  it('rejects a flipped ciphertext byte, a flipped tag byte and a truncated payload', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const [enc] = await codec.encode([jsonPayload('hello')]);
    const data = Buffer.from(enc?.data ?? []);
    for (const at of [14, data.length - 1]) {
      const bad = Buffer.from(data);
      bad[at] = (bad[at] ?? 0) ^ 1;
      await expect(codec.decode([{ ...enc, data: bad }])).rejects.toThrow();
    }
    await expect(codec.decode([{ ...enc, data: data.subarray(0, 20) }])).rejects.toThrow(
      /too short/,
    );
  });

  it('rejects the wrong key under the same id, and an unknown key id', async () => {
    const [enc] = await new AesGcmPayloadCodec(keyValue('k1')).encode([jsonPayload('hello')]);
    await expect(new AesGcmPayloadCodec(keyValue('k1')).decode([enc ?? {}])).rejects.toThrow();
    await expect(new AesGcmPayloadCodec(keyValue('k2')).decode([enc ?? {}])).rejects.toThrow(
      /unknown encryption-key-id/,
    );
  });

  it('round-trips the real Payload type of the SDK (metadata and data survive)', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const original = proto.temporal.api.common.v1.Payload.create({
      metadata: { encoding: Buffer.from('binary/plain'), extra: Buffer.from('m') },
      data: Buffer.from([0, 1, 2, 255]),
    });
    const [enc] = await codec.encode([original]);
    const [dec] = await codec.decode([enc ?? {}]);
    expect(Buffer.from(dec?.data ?? [])).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(Buffer.from(dec?.metadata?.['extra'] ?? []).toString()).toBe('m');
  });
});

describe('TEMPORAL_PAYLOAD_KEY config (#906)', () => {
  it('treats unset and empty as unset outside production', () => {
    expect(schema.parse({}).TEMPORAL_PAYLOAD_KEY).toBeUndefined();
    expect(schema.parse({ TEMPORAL_PAYLOAD_KEY: '' }).TEMPORAL_PAYLOAD_KEY).toBeUndefined();
    expect(temporalClientDataConverter(schema.parse({}))).toBeUndefined();
    expect(temporalWorkerDataConverter(schema.parse({}))).toBeUndefined();
  });

  it('refuses a missing or empty key in production', () => {
    for (const env of [{}, { TEMPORAL_PAYLOAD_KEY: '' }]) {
      const res = schema.safeParse({ NODE_ENV: 'production', ...env });
      expect(res.success).toBe(false);
      expect(res.error?.issues[0]?.path).toEqual(['TEMPORAL_PAYLOAD_KEY']);
    }
    expect(
      schema.safeParse({ NODE_ENV: 'production', TEMPORAL_PAYLOAD_KEY: keyValue() }).success,
    ).toBe(true);
  });

  it('refuses a malformed key in every environment, without echoing the value', () => {
    const b64 = (n: number): string => randomBytes(n).toString('base64');
    const bad = [
      `k1:${b64(16)}`, // wrong length
      `k1:${b64(33)}`,
      b64(32), // no key id
      `:${b64(32)}`, // empty key id
      `k 1:${b64(32)}`, // bad key id characters
      'k1:not base64!!', // bad base64
      `k1:${b64(32)}`.replace(/.$/, ''), // truncated base64
    ];
    for (const value of bad) {
      const res = schema.safeParse({ TEMPORAL_PAYLOAD_KEY: value });
      expect(res.success, value).toBe(false);
      expect(JSON.stringify(res.error?.issues)).not.toContain(value);
      expect(() => new AesGcmPayloadCodec(value)).toThrow(/TEMPORAL_PAYLOAD_KEY/);
    }
  });

  it('refuses base64 with non-canonical padding bits', () => {
    // 32 bytes end in "=": the last character carries 2 spare bits that must be zero.
    const canonical = Buffer.alloc(32, 1).toString('base64');
    const last = canonical.charAt(canonical.length - 2);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const other = alphabet.charAt((alphabet.indexOf(last) + 1) % alphabet.length);
    const bad = `${canonical.slice(0, -2)}${other}=`;
    expect(Buffer.from(bad.slice(0, -1) + '=', 'base64')).toHaveLength(32);
    expect(schema.safeParse({ TEMPORAL_PAYLOAD_KEY: `k1:${bad}` }).success).toBe(false);
    expect(schema.safeParse({ TEMPORAL_PAYLOAD_KEY: `k1:${canonical}` }).success).toBe(true);
  });

  it('accepts a key whose id has dots, dashes and underscores', () => {
    expect(schema.safeParse({ TEMPORAL_PAYLOAD_KEY: keyValue('2026-11.a_b') }).success).toBe(true);
  });

  it('builds the client converter (codec only) and the worker converter (plus failure converter)', () => {
    const config = schema.parse({ TEMPORAL_PAYLOAD_KEY: keyValue() });
    const client = temporalClientDataConverter(config);
    expect(client?.payloadCodecs).toHaveLength(1);
    expect(client).not.toHaveProperty('failureConverterPath');
    const worker = temporalWorkerDataConverter(config);
    expect(worker?.payloadCodecs).toHaveLength(1);
    expect(worker?.failureConverterPath).toBe(failureConverterPath());
    expect(worker?.failureConverterPath).toMatch(/temporal-failure-converter\.(ts|js)$/);
  });
});
