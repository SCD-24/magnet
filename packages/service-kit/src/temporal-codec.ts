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

/** The SDK's protobuf `Payload` class. A default import: the package is CommonJS and plain Node ESM sees no named exports. */
const { Payload } = proto.temporal.api.common.v1;

/** The SDK's serialization context, as it reaches a codec (experimental in SDK 1.25.0). */
export type { SerializationContext };
export { AAD_METADATA, AAD_WORKFLOW_V1, workflowAad };

/** A Temporal `Payload` (metadata map plus data bytes), as the SDK hands it to a codec. */
export type CodecPayload = temporal.api.common.v1.IPayload;

/** Structural twin of `@temporalio/common`'s `PayloadCodec` (SDK 1.25.0), so service-kit needs no SDK. */
export interface TemporalPayloadCodec {
  encode(payloads: CodecPayload[], context?: SerializationContext): Promise<CodecPayload[]>;
  decode(payloads: CodecPayload[], context?: SerializationContext): Promise<CodecPayload[]>;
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
/** Separates the keys of a TEMPORAL_PAYLOAD_KEY list: the first encrypts, every key decrypts. */
const KEY_SEPARATOR = ',';
/** Most keys one TEMPORAL_PAYLOAD_KEY may list (a rotation holds two or three). */
export const MAX_PAYLOAD_KEYS = 8;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** An empty value counts as unset (Helm renders no empty env, Compose may pass one). */
const unsetWhenEmpty = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

/**
 * TEMPORAL_PAYLOAD_STRICT (#946): 'true' or '1' refuses plaintext on decode, 'false', '0' or empty leaves
 * it accepted. Anything else is an error, never a silent "off": a typo must not drop the protection.
 */
const strictFlag = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
  z
    .enum(['', 'true', '1', 'false', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
);

/**
 * Zod shape of the Temporal payload encryption environment (#906): spread it into a service's env
 * object. TEMPORAL_PAYLOAD_KEY is `<keyId>:<base64 of 32 random bytes>` (Vault
 * magnet/temporal/payload-codec), or several of them separated by commas for a rotation (the first
 * encrypts, all decrypt); unset or empty means payloads stay plaintext (dev and Compose).
 * An invalid value is refused at parse time, in every environment.
 */
export const temporalCodecShape = {
  TEMPORAL_PAYLOAD_KEY: unsetWhenEmpty.superRefine((value, ctx) => {
    if (value === undefined) return;
    const problem = payloadKeyProblem(value);
    // The message never contains the value: it is a secret.
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
  }),
  /** Refuse plaintext payloads on decode (#946 strict mode). Off unless 'true' or '1'. Needs the key. */
  TEMPORAL_PAYLOAD_STRICT: strictFlag,
};

/** The parsed Temporal payload encryption environment. */
export interface TemporalCodecConfig {
  NODE_ENV?: string | undefined;
  TEMPORAL_PAYLOAD_KEY?: string | undefined;
  TEMPORAL_PAYLOAD_STRICT?: boolean | undefined;
}

/** One parsed `<keyId>:<base64>` entry. */
interface PayloadKey {
  id: string;
  key: Buffer;
}

/**
 * Why one `<keyId>:<base64>` entry is invalid, without echoing it.
 * @param value - the raw entry.
 * @returns a message, or undefined when valid.
 */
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
  // Refuse non-canonical padding bits: the text must be exactly what its bytes encode to.
  if (raw.toString('base64') !== b64) return `${format} (not canonical base64)`;
  return undefined;
}

/**
 * Why a TEMPORAL_PAYLOAD_KEY value is invalid, without echoing it. The value is one entry
 * `<keyId>:<base64>` or a comma-separated list of up to MAX_PAYLOAD_KEYS entries with distinct key
 * ids: the first entry encrypts, every entry decrypts (key rotation).
 * @param value - the raw value.
 * @returns a message, or undefined when valid.
 */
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

/**
 * Parses a valid TEMPORAL_PAYLOAD_KEY value.
 * @param value - the raw value.
 * @returns the keys in order: the first encrypts.
 * @throws Error when the value is malformed (the message never contains the value).
 */
function parsePayloadKeys(value: string): PayloadKey[] {
  const problem = payloadKeyProblem(value);
  if (problem !== undefined) throw new Error(problem);
  return value.split(KEY_SEPARATOR).map((entry) => {
    const sep = entry.indexOf(':');
    return { id: entry.slice(0, sep), key: Buffer.from(entry.slice(sep + 1), 'base64') };
  });
}

/**
 * zod superRefine step: production refuses to start without TEMPORAL_PAYLOAD_KEY, so a missing
 * Vault entry never silently leaves task text in Temporal's database as plaintext.
 * @param env - parsed environment.
 * @param ctx - zod refinement context.
 */
export function refineTemporalCodec(env: TemporalCodecConfig, ctx: z.RefinementCtx): void {
  // Strict decode without a key would be a no-op that reads as protection: refuse it.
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

/** Options of {@link AesGcmPayloadCodec}. */
export interface CodecOptions {
  /** Refuse payloads that are not encrypted (#946 strict mode). */
  strict?: boolean;
  /** Told the `encoding` of each plaintext payload let through in non-strict mode (#946 step 2). */
  onPlaintext?: (encoding: string) => void;
}

/**
 * AES-256-GCM payload codec (the format of Temporal's encryption sample): the whole serialised
 * `Payload` is encrypted under a random 12-byte IV, and the result carries
 * `encoding: binary/encrypted` plus `encryption-key-id`. Encoding uses the first key of the list;
 * decoding picks the key by that id, so a rotation lists the new key next to the old one.
 * Decoding passes payloads without that encoding through unchanged (plaintext written before the
 * key existed) unless `strict` is set (#946), which refuses them; an encrypted payload with an
 * unknown key id or a failed GCM tag always throws.
 * policy-guard encrypts its `approvalResolved` signal in the same format (Rust).
 *
 * Workflow binding (#946 step 6): when the SDK passes a serialization context that names a workflow
 * (`workflowAad`), encode authenticates `magnet/v1|<namespace>|<workflowId>` as GCM associated data
 * and adds `encryption-aad: wf-v1`. Decode uses the associated data only when the payload carries
 * that marker, and then needs a context naming a workflow, so a ciphertext copied from one workflow
 * into another fails its tag check. Payloads without the marker (written before this, or encoded
 * without a context) decode with empty associated data, as before. An unknown marker value throws.
 * Not yet enforced: an attacker who can strip the marker from a payload that was never bound still
 * gets it decoded (a later step refuses unbound payloads in workflow context).
 * This gives confidentiality, and the binding above; not sender authentication.
 */
export class AesGcmPayloadCodec implements TemporalPayloadCodec {
  private readonly onPlaintext: ((encoding: string) => void) | undefined;
  private readonly key: Buffer;
  private readonly keyId: string;
  private readonly keysById: ReadonlyMap<string, Buffer>;
  private readonly strict: boolean;

  /**
   * @param keyValue - `<keyId>:<base64 of 32 bytes>`, or a comma-separated list of them: the
   *   first key encrypts, every key decrypts.
   * @param options - `strict`: refuse payloads that are not encrypted (default: pass them through).
   *   `onPlaintext`: called with the payload's `encoding` (never its data) each time a plaintext
   *   payload is passed through in non-strict mode, so a release can count them before strict
   *   is turned on (#946 step 2). It is not called in strict mode, which throws instead.
   * @throws Error when the value is malformed (the message never contains the value).
   */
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

  /**
   * Encrypt each payload, bound to the workflow the context names (if any).
   * @param payloads - the payloads to encrypt.
   * @param context - the SDK's serialization context, when it gives one.
   */
  async encode(payloads: CodecPayload[], context?: SerializationContext): Promise<CodecPayload[]> {
    const aad = workflowAad(context);
    return payloads.map((p) => this.encrypt(p, aad));
  }

  /**
   * Decrypt each encrypted payload; pass the others through.
   * @param payloads - the payloads to decode.
   * @param context - the SDK's serialization context, when it gives one.
   * @throws Error when a payload is bound to a workflow and the context names another one (or none).
   */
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

/**
 * Open one encrypted payload with its key and associated data.
 * @throws Error when the payload is too short or its GCM tag does not match.
 */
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

/** The `dataConverter` option of a Temporal `Client` (SDK 1.25.0 `DataConverter`). */
export interface TemporalClientDataConverter {
  payloadCodecs: TemporalPayloadCodec[];
}

/** Optional hooks of the data converter builders. */
export interface ConverterHooks {
  /**
   * Count the plaintext payloads the codec lets through (non-strict mode only) with a warning line
   * per minute from this logger, see `plaintextPayloadReporter` (#946 step 2).
   */
  observe?: { logger: PlaintextWarnLogger; service: string };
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
 * @param hooks - `observe`: count plaintext payloads, see {@link plaintextPayloadReporter}.
 * @returns the data converter, or undefined (plaintext, dev and Compose only) when no key is set.
 * @throws Error when the key is malformed.
 */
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
  hooks: ConverterHooks = {},
): TemporalWorkerDataConverter | undefined {
  const client = temporalClientDataConverter(config, hooks);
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
