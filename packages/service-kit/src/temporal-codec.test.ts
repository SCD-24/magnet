import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
import { PLAINTEXT_DECODED_EVENT, plaintextPayloadReporter } from './temporal-plaintext.js';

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

describe('key rotation: a TEMPORAL_PAYLOAD_KEY list (#946)', () => {
  const oldKey = keyValue('old');
  const newKey = keyValue('new');
  const meta = (p: { metadata?: Record<string, Uint8Array> | null }, k: string): string =>
    Buffer.from(p.metadata?.[k] ?? []).toString();

  it('encrypts with the first key and decrypts payloads of every listed key', async () => {
    const before = new AesGcmPayloadCodec(oldKey);
    const rotated = new AesGcmPayloadCodec(`${newKey},${oldKey}`);
    const [fromOld] = await before.encode([jsonPayload('history')]);
    const [fromNew] = await rotated.encode([jsonPayload('fresh')]);
    expect(meta(fromNew ?? {}, KEY_ID_METADATA)).toBe('new');
    expect(meta(fromOld ?? {}, KEY_ID_METADATA)).toBe('old');
    const [a, b] = await rotated.decode([fromOld ?? {}, fromNew ?? {}]);
    expect(Buffer.from(a?.data ?? []).toString()).toBe('history');
    expect(Buffer.from(b?.data ?? []).toString()).toBe('fresh');
  });

  it('after the old key is dropped its payloads fail loudly, not silently', async () => {
    const [fromOld] = await new AesGcmPayloadCodec(oldKey).encode([jsonPayload('history')]);
    await expect(new AesGcmPayloadCodec(newKey).decode([fromOld ?? {}])).rejects.toThrow(
      /unknown encryption-key-id/,
    );
  });

  it('refuses a list with a repeated id, an empty entry, a bad entry or too many keys', () => {
    const [id, b64] = oldKey.split(':');
    const many = Array.from({ length: 9 }, (_, i) => keyValue(`k${i}`)).join(',');
    for (const value of [
      `${oldKey},${id}:${randomBytes(32).toString('base64')}`,
      `${oldKey},`,
      `,${oldKey}`,
      `${oldKey},bad`,
      `${oldKey},x:${b64?.slice(1)}`,
      many,
    ]) {
      const res = schema.safeParse({ TEMPORAL_PAYLOAD_KEY: value });
      expect(res.success, value).toBe(false);
      expect(JSON.stringify(res.error?.issues)).not.toContain(b64);
      expect(() => new AesGcmPayloadCodec(value)).toThrow(/TEMPORAL_PAYLOAD_KEY/);
    }
    expect(schema.safeParse({ TEMPORAL_PAYLOAD_KEY: `${newKey},${oldKey}` }).success).toBe(true);
    expect(
      schema.safeParse({
        TEMPORAL_PAYLOAD_KEY: Array.from({ length: 8 }, (_, i) => keyValue(`k${i}`)).join(','),
      }).success,
    ).toBe(true);
  });

  it('decrypts the payload policy-guard (Rust) wrote: known answer shared with its unit test', async () => {
    const hex = readFileSync(
      new URL('../../../services/policy-guard/src/clients/payload_codec_kat.hex', import.meta.url),
      'utf8',
    ).trim();
    const codec = new AesGcmPayloadCodec(`k1:${Buffer.alloc(32, 1).toString('base64')}`);
    const [plain] = await codec.decode([
      {
        metadata: {
          encoding: Buffer.from(ENCRYPTED_ENCODING),
          [KEY_ID_METADATA]: Buffer.from('k1'),
        },
        data: Buffer.from(hex, 'hex'),
      },
    ]);
    expect(meta(plain ?? {}, 'encoding')).toBe('json/plain');
    expect(Buffer.from(plain?.data ?? []).toString()).toBe('{"a":1}');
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

describe('TEMPORAL_PAYLOAD_STRICT: refuse plaintext on decode (#946)', () => {
  const parse = (env: Record<string, unknown>) => schema.safeParse(env);

  it('is off by default and for false, 0 and empty', () => {
    const key = keyValue();
    for (const v of [undefined, '', 'false', '0', ' FALSE ']) {
      const r = parse({ TEMPORAL_PAYLOAD_KEY: key, TEMPORAL_PAYLOAD_STRICT: v });
      expect(r.success).toBe(true);
      expect(r.data?.TEMPORAL_PAYLOAD_STRICT).toBe(false);
    }
  });

  it('is on for true and 1', () => {
    const key = keyValue();
    for (const v of ['true', '1', ' True ']) {
      const r = parse({ TEMPORAL_PAYLOAD_KEY: key, TEMPORAL_PAYLOAD_STRICT: v });
      expect(r.data?.TEMPORAL_PAYLOAD_STRICT).toBe(true);
    }
  });

  it('refuses a typo instead of silently turning protection off', () => {
    const key = keyValue();
    for (const v of ['ture', 'yes', 'on', 'enabled']) {
      expect(parse({ TEMPORAL_PAYLOAD_KEY: key, TEMPORAL_PAYLOAD_STRICT: v }).success).toBe(false);
    }
  });

  it('refuses strict without a key (it would protect nothing)', () => {
    expect(parse({ TEMPORAL_PAYLOAD_STRICT: 'true' }).success).toBe(false);
    expect(parse({ TEMPORAL_PAYLOAD_KEY: '', TEMPORAL_PAYLOAD_STRICT: '1' }).success).toBe(false);
    expect(parse({ TEMPORAL_PAYLOAD_STRICT: 'false' }).success).toBe(true);
  });

  it('refuses plaintext payloads, with and without metadata, and still decrypts encrypted ones', async () => {
    const key = keyValue();
    const strict = new AesGcmPayloadCodec(key, { strict: true });
    const lax = new AesGcmPayloadCodec(key);
    const [enc] = await lax.encode([jsonPayload('{"a":1}')]);
    expect(await strict.decode([enc ?? {}])).toEqual(await lax.decode([enc ?? {}]));
    await expect(strict.decode([jsonPayload('{"approved":true}')])).rejects.toThrow(
      /not encrypted/,
    );
    await expect(strict.decode([{ data: Buffer.from('x') }])).rejects.toThrow(/not encrypted/);
    await expect(
      strict.decode([
        { metadata: { encoding: Buffer.from('binary/plain') }, data: Buffer.from('x') },
      ]),
    ).rejects.toThrow(/not encrypted/);
    // One plaintext payload in a batch fails the whole batch, never a partial pass.
    await expect(strict.decode([enc ?? {}, jsonPayload('x')])).rejects.toThrow(/not encrypted/);
  });

  it('the error does not echo the payload', async () => {
    const strict = new AesGcmPayloadCodec(keyValue(), { strict: true });
    await expect(strict.decode([jsonPayload('secret plan')])).rejects.not.toThrow(/secret plan/);
  });

  it('builds a strict codec only when the config says so', async () => {
    const key = keyValue();
    const strictCfg = schema.parse({ TEMPORAL_PAYLOAD_KEY: key, TEMPORAL_PAYLOAD_STRICT: 'true' });
    const laxCfg = schema.parse({ TEMPORAL_PAYLOAD_KEY: key });
    for (const build of [temporalClientDataConverter, temporalWorkerDataConverter]) {
      const [strictCodec] = build(strictCfg)?.payloadCodecs ?? [];
      const [laxCodec] = build(laxCfg)?.payloadCodecs ?? [];
      await expect(strictCodec?.decode([jsonPayload('x')])).rejects.toThrow(/not encrypted/);
      expect(await laxCodec?.decode([jsonPayload('x')])).toEqual([jsonPayload('x')]);
    }
  });
});

describe('plaintext payload report (#946 step 2: observe, change nothing else)', () => {
  const lines: { fields: Record<string, unknown>; message: string }[] = [];
  const logger = {
    warn: (fields: Record<string, unknown>, message: string) => lines.push({ fields, message }),
  };

  it('tells the hook the encoding of each plaintext payload and still passes it through', async () => {
    const seen: string[] = [];
    const codec = new AesGcmPayloadCodec(keyValue(), { onPlaintext: (e) => seen.push(e) });
    const plain = jsonPayload('secret plan');
    const out = await codec.decode([plain, { data: Buffer.from('x') }]);
    expect(out[0]).toEqual(plain);
    expect(seen).toEqual(['json/plain', 'none']);
  });

  it('is not called for an encrypted payload, nor in strict mode (it throws there)', async () => {
    const key = keyValue();
    const seen: string[] = [];
    const lax = new AesGcmPayloadCodec(key, { onPlaintext: (e) => seen.push(e) });
    const [enc] = await lax.encode([jsonPayload('{"a":1}')]);
    await lax.decode([enc ?? {}]);
    const strict = new AesGcmPayloadCodec(key, { strict: true, onPlaintext: (e) => seen.push(e) });
    await expect(strict.decode([jsonPayload('x')])).rejects.toThrow(/not encrypted/);
    expect(seen).toEqual([]);
  });

  it('gives the hook a short log-safe label, never the data', async () => {
    const seen: string[] = [];
    const codec = new AesGcmPayloadCodec(keyValue(), { onPlaintext: (e) => seen.push(e) });
    const evil = {
      metadata: { encoding: Buffer.from('a b\n"{x}"' + 'z'.repeat(100)) },
      data: Buffer.from('secret'),
    };
    await codec.decode([evil]);
    expect(seen[0]?.length).toBeLessThanOrEqual(32);
    expect(seen[0]).toMatch(/^[A-Za-z0-9/._+?-]+$/);
    expect(seen.join()).not.toContain('secret');
  });

  it('logs the first one at once, then one line per interval with the counts', () => {
    lines.length = 0;
    let at = 1_000;
    const report = plaintextPayloadReporter(logger, 'agent-worker', 60_000, () => at);
    report('json/plain');
    report('json/plain');
    report('none');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toEqual({
      event: PLAINTEXT_DECODED_EVENT,
      service: 'agent-worker',
      encoding: 'json/plain',
      since_last_line: 1,
      total: 1,
    });
    at += 60_000;
    report('binary/null');
    expect(lines).toHaveLength(2);
    expect(lines[1]?.fields).toMatchObject({
      encoding: 'binary/null',
      since_last_line: 3,
      total: 4,
    });
  });

  it('the converters pass the hook to the codec and change nothing without it', async () => {
    const key = keyValue();
    const cfg = schema.parse({ TEMPORAL_PAYLOAD_KEY: key });
    for (const build of [temporalClientDataConverter, temporalWorkerDataConverter]) {
      const seen: string[] = [];
      const observe = { logger: { warn: () => seen.push('json/plain') }, service: 'svc' };
      const [hooked] = build(cfg, { observe })?.payloadCodecs ?? [];
      const [bare] = build(cfg)?.payloadCodecs ?? [];
      expect(await hooked?.decode([jsonPayload('x')])).toEqual([jsonPayload('x')]);
      expect(await bare?.decode([jsonPayload('x')])).toEqual([jsonPayload('x')]);
      expect(seen).toEqual(['json/plain']);
    }
  });
});
