import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { sendError } from '@magnet/service-kit';

const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

/** Seconds a client is told to wait (`Retry-After`) before retrying an unavailable upstream. */
export const UPSTREAM_RETRY_AFTER_SECONDS = 5;

/**
 * Whether an upstream failure means "not reachable right now" (worth retrying): the registry or
 * computer runtime answered Unavailable (connection refused, reset, DNS) or timed out. Transport
 * errors reach us as `ConnectError` with `Code.Unavailable`, so a plain `Error` is not one.
 * @param err - what the upstream call threw.
 */
export function isUpstreamUnavailable(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    (err.code === Code.Unavailable || err.code === Code.DeadlineExceeded)
  );
}

/**
 * The HTTP status an upstream failure maps to: 503 when the upstream is unavailable, else 502.
 * @param err - what the upstream call threw.
 */
export function upstreamStatus(err: unknown): number {
  return isUpstreamUnavailable(err) ? HTTP_UNAVAILABLE : HTTP_BAD_GATEWAY;
}

/**
 * Answer an unmapped upstream (registry / computer runtime) failure: 503 with `Retry-After` when
 * the upstream is unavailable or timed out, 502 for anything else. The `code` string is the same
 * either way, so clients tell the cases apart by status only.
 * @param res - the response.
 * @param err - what the upstream call threw.
 * @param code - machine-readable error code, e.g. `registry_unavailable`.
 * @param message - human-readable message; defaults to `code` with spaces.
 */
export function sendUpstreamError(
  res: ServerResponse,
  err: unknown,
  code: string,
  message: string = code.replace(/_/g, ' '),
): void {
  const status = upstreamStatus(err);
  if (status === HTTP_UNAVAILABLE) {
    res.setHeader('retry-after', String(UPSTREAM_RETRY_AFTER_SECONDS));
  }
  sendError(res, status, code, message);
}
