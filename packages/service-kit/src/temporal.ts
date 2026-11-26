/**
 * Temporal payload encryption (#906). A separate entry point (`@magnet/service-kit/temporal`) so
 * services that do not use Temporal never load the Temporal SDK packages.
 */
export {
  AesGcmPayloadCodec,
  ENCRYPTED_ENCODING,
  KEY_ID_METADATA,
  dataConverterOption,
  failureConverterPath,
  refineTemporalCodec,
  temporalCodecShape,
  temporalClientDataConverter,
  temporalWorkerDataConverter,
} from './temporal-codec.js';
export type {
  CodecPayload,
  TemporalCodecConfig,
  TemporalClientDataConverter,
  TemporalWorkerDataConverter,
  TemporalPayloadCodec,
} from './temporal-codec.js';
