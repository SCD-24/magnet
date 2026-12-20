import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { sendError } from '@magnet/service-kit';

const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

export const UPSTREAM_RETRY_AFTER_SECONDS = 5;

export function isUpstreamUnavailable(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    (err.code === Code.Unavailable || err.code === Code.DeadlineExceeded)
  );
}

export function upstreamStatus(err: unknown): number {
  return isUpstreamUnavailable(err) ? HTTP_UNAVAILABLE : HTTP_BAD_GATEWAY;
}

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
