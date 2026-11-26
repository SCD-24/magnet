import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import proto from '@temporalio/proto';
import type { temporal } from '@temporalio/proto';
import { z } from 'zod';

/** The SDK's protobuf `Payload` class. A default import: the package is CommonJS and plain Node ESM sees no named exports. */
const { Payload } = proto.temporal.api.common.v1;

/** A Temporal `Payload` (metadata map plus data bytes), as the SDK hands it to a codec. */
export type CodecPayload = temporal.api.common.v1.IPayload;

/** Structural twin of `@temporalio/common`'s `PayloadCodec` (SDK 1.25.0), so service-kit needs no SDK. */
export interface TemporalPayloadCodec {
  encode(payloads: CodecPayload[]): Promise<CodecPayload[]>;
  decode(payloads: CodecPayload[]): Promise<CodecPayload[]>;
}

/** Payload `encoding` metadata value of an encrypted payload. */
export const ENCRYPTED_ENCODING = 'binary/encrypted';
/** Payload metadata key holding the id of the key that encrypted it. */
export const KEY_ID_METADATA = 'encryption-key-id';

const ENCODING_METADATA = 'encoding';
const KEY_BYTES = 32;
/** Padded base64 has a multiple of this many characters. */
const BASE64_QUANTUM = 4;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** An empty value counts as unset (Helm renders no empty env, Compose may pass one). */
const unsetWhenEmpty = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

/**
 * Zod shape of the Temporal payload encryption environment (#906): spread it into a service's env
 * object. TEMPORAL_PAYLOAD_KEY is `<keyId>:<base64 of 32 random bytes>` (Vault
 * magnet/temporal/payload-codec); unset or empty means payloads stay plaintext (dev and Compose).
 * An invalid value is refused at parse time, in every environment.
 */
export const temporalCodecShape = {
  TEMPORAL_PAYLOAD_KEY: unsetWhenEmpty.superRefine((value, ctx) => {
    if (value === undefined) return;
    const problem = payloadKeyProblem(value);
    // The message never contains the value: it is a secret.
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
  }),
};

/** The parsed Temporal payload encryption environment. */
export interface TemporalCodecConfig {
  NODE_ENV?: string | undefined;
  TEMPORAL_PAYLOAD_KEY?: string | undefined;
}

/**
 * Why a TEMPORAL_PAYLOAD_KEY value is invalid, without echoing it.
 * @param value - the raw `<keyId>:<base64>` value.
 * @returns a message, or undefined when valid.
 */
function payloadKeyProblem(value: string): string | undefined {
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
  // Refuse non-canonical padding bits: the text must be exactly what its bytes encode to.
  if (raw.toString('base64') !== b64) return `${format} (not canonical base64)`;
  return undefined;
}

/**
 * zod superRefine step: production refuses to start without TEMPORAL_PAYLOAD_KEY, so a missing
 * Vault entry never silently leaves task text in Temporal's database as plaintext.
 * @param env - parsed environment.
 * @param ctx - zod refinement context.
 */
export function refineTemporalCodec(env: TemporalCodecConfig, ctx: z.RefinementCtx): void {
  if (env.NODE_ENV === 'production' && env.TEMPORAL_PAYLOAD_KEY === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['TEMPORAL_PAYLOAD_KEY'],
      message: 'required in production (Vault magnet/temporal/payload-codec, key "key")',
    });
  }
}

/**
 * AES-256-GCM payload codec (the format of Temporal's encryption sample): the whole serialised
 * `Payload` is encrypted under a random 12-byte IV, and the result carries
 * `encoding: binary/encrypted` plus `encryption-key-id`. Decoding passes payloads without that
 * encoding through unchanged (plaintext written before the key existed, and policy-guard's raw
 * `json/plain` signals); an encrypted payload with an unknown key id or a failed GCM tag throws.
 * This gives confidentiality only, not sender authentication.
 */
export class AesGcmPayloadCodec implements TemporalPayloadCodec {
  private readonly key: Buffer;
  private readonly keyId: string;

  /**
   * @param keyValue - `<keyId>:<base64 of 32 bytes>`.
   * @throws Error when the value is malformed (the message never contains the value).
   */
  constructor(keyValue: string) {
    const problem = payloadKeyProblem(keyValue);
    if (problem !== undefined) throw new Error(problem);
    const sep = keyValue.indexOf(':');
    this.keyId = keyValue.slice(0, sep);
    this.key = Buffer.from(keyValue.slice(sep + 1), 'base64');
  }

  /** Encrypt each payload. */
  async encode(payloads: CodecPayload[]): Promise<CodecPayload[]> {
    return payloads.map((p) => this.encrypt(p));
  }

  /** Decrypt each encrypted payload; pass the others through. */
  async decode(payloads: CodecPayload[]): Promise<CodecPayload[]> {
    return payloads.map((p) => this.decrypt(p));
  }

  private encrypt(payload: CodecPayload): CodecPayload {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const plain = Payload.encode(payload).finish();
    const data = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return {
      metadata: {
        [ENCODING_METADATA]: Buffer.from(ENCRYPTED_ENCODING),
        [KEY_ID_METADATA]: Buffer.from(this.keyId),
      },
      data,
    };
  }

  private decrypt(payload: CodecPayload): CodecPayload {
    const encoding = payload.metadata?.[ENCODING_METADATA];
    if (encoding === undefined || encoding === null) return payload;
    if (Buffer.from(encoding).toString() !== ENCRYPTED_ENCODING) return payload;
    const id = payload.metadata?.[KEY_ID_METADATA];
    if (id === undefined || id === null || Buffer.from(id).toString() !== this.keyId) {
      throw new Error('encrypted payload has an unknown encryption-key-id');
    }
    const data = Buffer.from(payload.data ?? new Uint8Array());
    if (data.length < IV_BYTES + TAG_BYTES) throw new Error('encrypted payload is too short');
    const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, IV_BYTES));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    const plain = Buffer.concat([
      decipher.update(data.subarray(IV_BYTES, data.length - TAG_BYTES)),
      decipher.final(),
    ]);
    return Payload.decode(plain);
  }
}

/** The `dataConverter` option of a Temporal `Client` (SDK 1.25.0 `DataConverter`). */
export interface TemporalClientDataConverter {
  payloadCodecs: TemporalPayloadCodec[];
}

/** The `dataConverter` option of a Temporal `Worker`: the client one plus the failure converter. */
export interface TemporalWorkerDataConverter extends TemporalClientDataConverter {
  /** Module exporting `failureConverter` (the SDK takes a path, not an instance). */
  failureConverterPath: string;
}

/**
 * Path of the module that exports the failure converter (`temporal-failure-converter`): the
 * compiled `.js` in a built image, the `.ts` source under tsx.
 * @returns an absolute file path.
 */
export function failureConverterPath(): string {
  const js = fileURLToPath(new URL('./temporal-failure-converter.js', import.meta.url));
  return existsSync(js)
    ? js
    : fileURLToPath(new URL('./temporal-failure-converter.ts', import.meta.url));
}

/**
 * The `dataConverter` for a Temporal `Client` (#906): the AES-GCM codec when TEMPORAL_PAYLOAD_KEY
 * is set. A client needs no failure converter: it decodes encoded failure attributes by default.
 * @param config - parsed environment.
 * @returns the data converter, or undefined (plaintext, dev and Compose only) when no key is set.
 * @throws Error when the key is malformed.
 */
export function temporalClientDataConverter(
  config: TemporalCodecConfig,
): TemporalClientDataConverter | undefined {
  if (config.TEMPORAL_PAYLOAD_KEY === undefined) return undefined;
  return { payloadCodecs: [new AesGcmPayloadCodec(config.TEMPORAL_PAYLOAD_KEY)] };
}

/**
 * The `dataConverter` for a Temporal `Worker` (#906): the codec plus a failure converter that
 * moves error messages and stack traces into encoded attributes, which the codec encrypts
 * (otherwise they stay plaintext and can carry task text).
 * @param config - parsed environment.
 * @returns the data converter, or undefined (plaintext, dev and Compose only) when no key is set.
 * @throws Error when the key is malformed.
 */
export function temporalWorkerDataConverter(
  config: TemporalCodecConfig,
): TemporalWorkerDataConverter | undefined {
  const client = temporalClientDataConverter(config);
  if (client === undefined) return undefined;
  return { ...client, failureConverterPath: failureConverterPath() };
}

/**
 * `{ dataConverter }` for the options of a `Client` or `Worker`, or `{}` when payload encryption is
 * off (the SDK default is plaintext).
 * @param dataConverter - the result of `temporalClientDataConverter` / `temporalWorkerDataConverter`.
 * @returns an object to spread into the options.
 */
export function dataConverterOption<T>(dataConverter: T | undefined): { dataConverter?: T } {
  return dataConverter === undefined ? {} : { dataConverter };
}
