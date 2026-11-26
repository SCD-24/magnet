import { DefaultFailureConverter } from '@temporalio/common';

/**
 * Failure converter for Temporal workers (#906). The SDK loads it by path
 * (`DataConverter.failureConverterPath`, see `temporalDataConverter`) in the worker and inside the
 * workflow bundle. It moves error messages and stack traces into encoded attributes, which the
 * payload codec then encrypts; decoding handles both forms, so old plaintext failures still read.
 */
export const failureConverter = new DefaultFailureConverter({ encodeCommonAttributes: true });
