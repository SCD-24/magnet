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

const NON_RETRYABLE_GATEWAY_CODES: ReadonlySet<Code> = new Set([
  Code.Unauthenticated,
  Code.InvalidArgument,
]);

function upstreamStatusDetail(err: ConnectError): { [UPSTREAM_STATUS_DETAIL]?: number } {
  const status = parseUpstreamStatus(err.metadata.get(UPSTREAM_STATUS_HEADER));
  return status === undefined ? {} : { [UPSTREAM_STATUS_DETAIL]: status };
}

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
