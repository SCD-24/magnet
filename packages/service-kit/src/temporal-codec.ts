import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import proto from '@temporalio/proto';
import type { temporal } from '@temporalio/proto';
import type { SerializationContext } from '@temporalio/common';
import { z } from 'zod';
import { AAD_METADATA, AAD_WORKFLOW_V1, payloadAad, workflowAad } from './temporal-aad.js';
import { encodingName, plaintextPayloadReporter } from './temporal-plaintext.js';
import type { PlaintextWarnLogger } from './temporal-plaintext.js';

const { Payload } = proto.temporal.api.common.v1;

export type { SerializationContext };
export { AAD_METADATA, AAD_WORKFLOW_V1, workflowAad };

export type CodecPayload = temporal.api.common.v1.IPayload;

export interface TemporalPayloadCodec {
  encode(payloads: CodecPayload[], context?: SerializationContext): Promise<CodecPayload[]>;
  decode(payloads: CodecPayload[], context?: SerializationContext): Promise<CodecPayload[]>;
}

export const ENCRYPTED_ENCODING = 'binary/encrypted';
export const KEY_ID_METADATA = 'encryption-key-id';

const ENCODING_METADATA = 'encoding';
const KEY_BYTES = 32;
const BASE64_QUANTUM = 4;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const KEY_SEPARATOR = ',';
export const MAX_PAYLOAD_KEYS = 8;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const unsetWhenEmpty = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

const strictFlag = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
  z
    .enum(['', 'true', '1', 'false', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
);

export const temporalCodecShape = {
  TEMPORAL_PAYLOAD_KEY: unsetWhenEmpty.superRefine((value, ctx) => {
    if (value === undefined) return;
    const problem = payloadKeyProblem(value);
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
  }),
  TEMPORAL_PAYLOAD_STRICT: strictFlag,
};

export interface TemporalCodecConfig {
  NODE_ENV?: string | undefined;
  TEMPORAL_PAYLOAD_KEY?: string | undefined;
  TEMPORAL_PAYLOAD_STRICT?: boolean | undefined;
}

interface PayloadKey {
  id: string;
  key: Buffer;
}

function payloadKeyEntryProblem(value: string): string | undefined {
  const sep = value.indexOf(':');
  const format = 'TEMPORAL_PAYLOAD_KEY must be <keyId>:<base64 of 32 bytes>';
  if (sep <= 0) return `${format} (no key id)`;
  if (!KEY_ID_PATTERN.test(value.slice(0, sep))) {
    return `${format} (key id must be 1-64 characters of A-Z a-z 0-9 . _ -)`;
  }
  const b64 = value.slice(sep + 1);
  if (!BASE64_PATTERN.test(b64) || b64.length % BASE64_QUANTUM !== 0)
    return `${format} (not base64)`;
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== KEY_BYTES) return `${format} (wrong key length)`;
  if (raw.toString('base64') !== b64) return `${format} (not canonical base64)`;
  return undefined;
}

function payloadKeyProblem(value: string): string | undefined {
  const entries = value.split(KEY_SEPARATOR);
  if (entries.length > MAX_PAYLOAD_KEYS) {
    return `TEMPORAL_PAYLOAD_KEY lists more than ${MAX_PAYLOAD_KEYS} keys`;
  }
  for (const entry of entries) {
    const problem = payloadKeyEntryProblem(entry);
    if (problem !== undefined) return problem;
  }
  const ids = entries.map((e) => e.slice(0, e.indexOf(':')));
  if (new Set(ids).size !== ids.length) return 'TEMPORAL_PAYLOAD_KEY repeats a key id';
  return undefined;
}

function parsePayloadKeys(value: string): PayloadKey[] {
  const problem = payloadKeyProblem(value);
  if (problem !== undefined) throw new Error(problem);
  return value.split(KEY_SEPARATOR).map((entry) => {
    const sep = entry.indexOf(':');
    return { id: entry.slice(0, sep), key: Buffer.from(entry.slice(sep + 1), 'base64') };
  });
}

export function refineTemporalCodec(env: TemporalCodecConfig, ctx: z.RefinementCtx): void {
  if (env.TEMPORAL_PAYLOAD_STRICT === true && env.TEMPORAL_PAYLOAD_KEY === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['TEMPORAL_PAYLOAD_STRICT'],
      message: 'TEMPORAL_PAYLOAD_STRICT needs TEMPORAL_PAYLOAD_KEY',
    });
  }
  if (env.NODE_ENV === 'production' && env.TEMPORAL_PAYLOAD_KEY === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['TEMPORAL_PAYLOAD_KEY'],
      message: 'required in production (Vault magnet/temporal/payload-codec, key "key")',
    });
  }
}

export interface CodecOptions {
  strict?: boolean;
  onPlaintext?: (encoding: string) => void;
}

export class AesGcmPayloadCodec implements TemporalPayloadCodec {
  private readonly onPlaintext: ((encoding: string) => void) | undefined;
  private readonly key: Buffer;
  private readonly keyId: string;
  private readonly keysById: ReadonlyMap<string, Buffer>;
  private readonly strict: boolean;

  constructor(keyValue: string, options: CodecOptions = {}) {
    this.strict = options.strict === true;
    this.onPlaintext = options.onPlaintext;
    const keys = parsePayloadKeys(keyValue);
    const [first] = keys;
    if (first === undefined) throw new Error('TEMPORAL_PAYLOAD_KEY lists no key');
    this.keyId = first.id;
    this.key = first.key;
    this.keysById = new Map(keys.map((k) => [k.id, k.key]));
  }

  async encode(payloads: CodecPayload[], context?: SerializationContext): Promise<CodecPayload[]> {
    const aad = workflowAad(context);
    return payloads.map((p) => this.encrypt(p, aad));
  }

  async decode(payloads: CodecPayload[], context?: SerializationContext): Promise<CodecPayload[]> {
    const aad = workflowAad(context);
    return payloads.map((p) => this.decrypt(p, aad));
  }

  private encrypt(payload: CodecPayload, aad: Buffer | undefined): CodecPayload {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    if (aad !== undefined) cipher.setAAD(aad);
    const plain = Payload.encode(payload).finish();
    const data = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return {
      metadata: {
        [ENCODING_METADATA]: Buffer.from(ENCRYPTED_ENCODING),
        [KEY_ID_METADATA]: Buffer.from(this.keyId),
        ...(aad === undefined ? {} : { [AAD_METADATA]: Buffer.from(AAD_WORKFLOW_V1) }),
      },
      data,
    };
  }

  private decrypt(payload: CodecPayload, contextAad: Buffer | undefined): CodecPayload {
    const encoding = payload.metadata?.[ENCODING_METADATA];
    if (
      encoding === undefined ||
      encoding === null ||
      Buffer.from(encoding).toString() !== ENCRYPTED_ENCODING
    ) {
      if (this.strict) throw new Error('payload is not encrypted (TEMPORAL_PAYLOAD_STRICT)');
      this.onPlaintext?.(encodingName(encoding));
      return payload;
    }
    const id = payload.metadata?.[KEY_ID_METADATA];
    const key =
      id === undefined || id === null ? undefined : this.keysById.get(Buffer.from(id).toString());
    if (key === undefined) throw new Error('encrypted payload has an unknown encryption-key-id');
    return open(key, payload, payloadAad(payload, contextAad));
  }
}

function open(key: Buffer, payload: CodecPayload, aad: Buffer | undefined): CodecPayload {
  const data = Buffer.from(payload.data ?? new Uint8Array());
  if (data.length < IV_BYTES + TAG_BYTES) throw new Error('encrypted payload is too short');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, IV_BYTES));
  if (aad !== undefined) decipher.setAAD(aad);
  decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
  const plain = Buffer.concat([
    decipher.update(data.subarray(IV_BYTES, data.length - TAG_BYTES)),
    decipher.final(),
  ]);
  return Payload.decode(plain);
}

export interface TemporalClientDataConverter {
  payloadCodecs: TemporalPayloadCodec[];
}

export interface ConverterHooks {
  observe?: { logger: PlaintextWarnLogger; service: string };
}

export interface TemporalWorkerDataConverter extends TemporalClientDataConverter {
  failureConverterPath: string;
}

export function failureConverterPath(): string {
  const js = fileURLToPath(new URL('./temporal-failure-converter.js', import.meta.url));
  return existsSync(js)
    ? js
    : fileURLToPath(new URL('./temporal-failure-converter.ts', import.meta.url));
}

export function temporalClientDataConverter(
  config: TemporalCodecConfig,
  hooks: ConverterHooks = {},
): TemporalClientDataConverter | undefined {
  if (config.TEMPORAL_PAYLOAD_KEY === undefined) return undefined;
  const strict = config.TEMPORAL_PAYLOAD_STRICT === true;
  const codec = new AesGcmPayloadCodec(config.TEMPORAL_PAYLOAD_KEY, {
    strict,
    ...(hooks.observe === undefined
      ? {}
      : { onPlaintext: plaintextPayloadReporter(hooks.observe.logger, hooks.observe.service) }),
  });
  return { payloadCodecs: [codec] };
}

export function temporalWorkerDataConverter(
  config: TemporalCodecConfig,
  hooks: ConverterHooks = {},
): TemporalWorkerDataConverter | undefined {
  const client = temporalClientDataConverter(config, hooks);
  if (client === undefined) return undefined;
  return { ...client, failureConverterPath: failureConverterPath() };
}

export function dataConverterOption<T>(dataConverter: T | undefined): { dataConverter?: T } {
  return dataConverter === undefined ? {} : { dataConverter };
}
