import type { ServerResponse } from 'node:http';
import { AuthError, sendError, HTTP_UNAUTHORIZED, HTTP_UNAVAILABLE } from '@magnet/service-kit';
import { UPSTREAM_RETRY_AFTER_SECONDS } from './upstream-errors.js';

export function sendAuthError(res: ServerResponse, err: AuthError): void {
  if (err.reason !== 'discovery') {
    return sendError(res, HTTP_UNAUTHORIZED, 'unauthorized', 'authentication required');
  }
  res.setHeader('retry-after', String(UPSTREAM_RETRY_AFTER_SECONDS));
  sendError(res, HTTP_UNAVAILABLE, 'auth_unavailable', 'auth unavailable');
}
