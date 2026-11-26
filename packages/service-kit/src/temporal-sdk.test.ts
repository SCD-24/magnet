import { randomBytes } from 'node:crypto';
import { ApplicationFailure, DefaultFailureConverter } from '@temporalio/common';
import {
  decodeArrayFromPayloads,
  decodeFailure,
  encodeErrorToFailure,
  encodeToPayloadsWithContext,
  loadDataConverter,
} from '@temporalio/common/internal/internal-non-workflow';
import { describe, expect, it } from 'vitest';
import { temporalClientDataConverter, temporalWorkerDataConverter } from './temporal-codec.js';

/*
 * Runs the codec through the SDK's own conversion path (the same helpers Client and Worker call), so
 * the option names and the failure-converter module contract are checked against the installed SDK
 * without a Temporal server.
 */
const config = { TEMPORAL_PAYLOAD_KEY: `k1:${randomBytes(32).toString('base64')}` };
const SECRET = 'launch codes for the secret plan';

describe('Temporal SDK integration (#906)', () => {
  it('encrypts workflow inputs through the SDK and reads them back; plaintext inputs still decode', async () => {
    const dc = loadDataConverter(temporalClientDataConverter(config));
    const payloads = await encodeToPayloadsWithContext(dc, undefined, [{ userText: SECRET }]);
    const wire = JSON.stringify(payloads);
    expect(wire).not.toContain(SECRET);
    expect(Buffer.from(payloads?.[0]?.metadata?.['encoding'] ?? []).toString()).toBe(
      'binary/encrypted',
    );
    expect(await decodeArrayFromPayloads(dc, payloads)).toEqual([{ userText: SECRET }]);

    const plain = await encodeToPayloadsWithContext(loadDataConverter({}), undefined, [
      { approvalId: 'A', approved: true },
    ]);
    expect(await decodeArrayFromPayloads(dc, plain)).toEqual([{ approvalId: 'A', approved: true }]);
  });

  it('a different key cannot read the payloads', async () => {
    const dc = loadDataConverter(temporalClientDataConverter(config));
    const other = loadDataConverter(
      temporalClientDataConverter({
        TEMPORAL_PAYLOAD_KEY: `k1:${randomBytes(32).toString('base64')}`,
      }),
    );
    const payloads = await encodeToPayloadsWithContext(dc, undefined, [SECRET]);
    await expect(decodeArrayFromPayloads(other, payloads)).rejects.toThrow();
  });

  it('the worker failure converter module loads and keeps messages out of the plaintext failure', async () => {
    const options = temporalWorkerDataConverter(config);
    expect(options).toBeDefined();
    const dc = loadDataConverter(options);
    expect(dc.failureConverter).toBeInstanceOf(DefaultFailureConverter);
    const failure = await encodeErrorToFailure(dc, ApplicationFailure.nonRetryable(SECRET, 'Boom'));
    expect(JSON.stringify(failure)).not.toContain(SECRET);
    expect(failure.message).not.toContain(SECRET);
    const decoded = await decodeFailure(dc.payloadCodecs, failure);
    const error = dc.failureConverter.failureToError(decoded, dc.payloadConverter);
    expect(error.message).toBe(SECRET);
  });

  it('without a key the default converters are used (plaintext)', async () => {
    const dc = loadDataConverter(temporalWorkerDataConverter({}));
    expect(dc.payloadCodecs).toEqual([]);
    const failure = await encodeErrorToFailure(dc, new Error(SECRET));
    expect(JSON.stringify(failure)).toContain(SECRET);
  });
});
