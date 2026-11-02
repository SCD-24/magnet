import type { ServerResponse } from 'node:http';
import { AuthError, sendError } from '@magnet/service-kit';
import { UPSTREAM_RETRY_AFTER_SECONDS } from './upstream-errors.js';

const HTTP_UNAUTHORIZED = 401;
const HTTP_UNAVAILABLE = 503;

/**
 * Answer a rejected bearer: 503 `auth_unavailable` when the IdP could not be reached, else 401.
 * @param res - the response to write the error to.
 * @param err - the rejection raised by the bearer verifier.
 */
export function sendAuthError(res: ServerResponse, err: AuthError): void {
  if (err.reason !== 'discovery') {
    return sendError(res, HTTP_UNAUTHORIZED, 'unauthorized', 'authentication required');
  }
  res.setHeader('retry-after', String(UPSTREAM_RETRY_AFTER_SECONDS));
  sendError(res, HTTP_UNAVAILABLE, 'auth_unavailable', 'auth unavailable');
}
