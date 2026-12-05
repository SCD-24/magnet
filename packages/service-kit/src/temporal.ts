/**
 * Temporal payload encryption (#906). A separate entry point (`@magnet/service-kit/temporal`) so
 * services that do not use Temporal never load the Temporal SDK packages.
 */
export {
  AAD_METADATA,
  AAD_WORKFLOW_V1,
  AesGcmPayloadCodec,
  ENCRYPTED_ENCODING,
  KEY_ID_METADATA,
  dataConverterOption,
  failureConverterPath,
  refineTemporalCodec,
  temporalCodecShape,
  temporalClientDataConverter,
  temporalWorkerDataConverter,
  workflowAad,
} from './temporal-codec.js';
export { PLAINTEXT_DECODED_EVENT, plaintextPayloadReporter } from './temporal-plaintext.js';
export type {
  CodecOptions,
  CodecPayload,
  ConverterHooks,
  SerializationContext,
  TemporalCodecConfig,
  TemporalClientDataConverter,
  TemporalWorkerDataConverter,
  TemporalPayloadCodec,
} from './temporal-codec.js';
export type { PlaintextWarnLogger } from './temporal-plaintext.js';
