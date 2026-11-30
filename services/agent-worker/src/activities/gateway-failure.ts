import {
  CONTEXT_TOO_LONG_HEADER,
  MODEL_GATEWAY_CODE_DETAIL,
  parseUpstreamStatus,
  UPSTREAM_STATUS_DETAIL,
  UPSTREAM_STATUS_HEADER,
  WORKER_FAILURE_TYPES,
} from '@magnet/runtime-contracts';
import { Code } from '@connectrpc/connect';
import type { ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';

/** Gateway codes a retry cannot fix: a rejected credential, or a request the provider refused. */
const NON_RETRYABLE_GATEWAY_CODES: ReadonlySet<Code> = new Set([
  Code.Unauthenticated,
  Code.InvalidArgument,
]);

/** The provider's HTTP status the gateway put in the error's metadata, as a failure detail. */
function upstreamStatusDetail(err: ConnectError): { [UPSTREAM_STATUS_DETAIL]?: number } {
  const status = parseUpstreamStatus(err.metadata.get(UPSTREAM_STATUS_HEADER));
  return status === undefined ? {} : { [UPSTREAM_STATUS_DETAIL]: status };
}

/**
 * The Temporal failure for a model gateway error: the Connect code name rides in the details
 * (Temporal keeps only the message of a plain ConnectError), with the provider's HTTP status as
 * a number when the gateway sent one. Retryable except for the codes in NON_RETRYABLE_GATEWAY_CODES.
 * @param err - the error the gateway client threw.
 * @returns the ApplicationFailure to throw from the activity.
 */
export function gatewayFailure(err: ConnectError): ApplicationFailure {
  return ApplicationFailure.create({
    message: err.message,
    type:
      err.metadata.get(CONTEXT_TOO_LONG_HEADER) === '1'
        ? WORKER_FAILURE_TYPES.modelContextTooLong
        : WORKER_FAILURE_TYPES.modelGateway,
    nonRetryable: NON_RETRYABLE_GATEWAY_CODES.has(err.code),
    details: [{ [MODEL_GATEWAY_CODE_DETAIL]: Code[err.code], ...upstreamStatusDetail(err) }],
    cause: err,
  });
}
