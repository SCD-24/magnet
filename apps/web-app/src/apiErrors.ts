import type { Skew } from './version/skew';
import { getSkew } from './version/skewState';

/** The 403 codes that mean the account may not use the app (see gatePhases.ts). */
const GATE_CODES = [
  'account_pending',
  'account_rejected',
  'account_suspended',
  'account_erasure_pending',
] as const;

/**
 * Whether a 403 body code is an account gate code.
 * @param code - the `code` of the error body.
 * @returns true for the codes in GATE_CODES; narrows to them.
 */
export function isGateCode(code: unknown): code is (typeof GATE_CODES)[number] {
  return GATE_CODES.some((known) => known === code);
}

const HTTP_NOT_FOUND = 404;
const HTTP_NOT_IMPLEMENTED = 501;

/** Body code and message platform-api sends for an unknown route (and for many missing items). */
const GENERIC_CODE = 'not_found';
const GENERIC_MESSAGE = 'not found';

/** Text shown when an older server lacks the route this web build called. */
export const UNSUPPORTED_TEXT = "Your server doesn't support this yet.";

/** Whether a 404 body is the generic `{ code: 'not_found', message?: 'not found' }`. */
function isGenericNotFound(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const { code, message } = body as { code?: unknown; message?: unknown };
  return code === GENERIC_CODE && (message === undefined || message === GENERIC_MESSAGE);
}

/**
 * Whether a failure reads as "the server does not support this yet". Codes and statuses are not
 * changed by this rule; it only picks the text.
 * @param skew - the session's web/server skew.
 * @param status - the HTTP status of the failure.
 * @param body - the parsed JSON error body, or null.
 * @returns true when the server is older and the status is 501, or a 404 with the generic body.
 */
export function isUnsupported(skew: Skew, status: number, body: unknown): boolean {
  if (skew !== 'server_older') return false;
  if (status === HTTP_NOT_IMPLEMENTED) return true;
  return status === HTTP_NOT_FOUND && isGenericNotFound(body);
}

/**
 * isUnsupported against the current session's skew.
 * @param status - the HTTP status of the failure.
 * @param body - the parsed JSON error body, or null.
 * @returns whether the failure reads as unsupported right now.
 */
export function isUnsupportedNow(status: number, body: unknown): boolean {
  return isUnsupported(getSkew(), status, body);
}
