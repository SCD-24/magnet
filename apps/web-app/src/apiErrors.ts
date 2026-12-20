import type { Skew } from './version/skew';
import { getSkew } from './version/skewState';

const GATE_CODES = [
  'account_pending',
  'account_rejected',
  'account_suspended',
  'account_erasure_pending',
] as const;

export function isGateCode(code: unknown): code is (typeof GATE_CODES)[number] {
  return GATE_CODES.some((known) => known === code);
}

const HTTP_NOT_FOUND = 404;
const HTTP_NOT_IMPLEMENTED = 501;

const GENERIC_CODE = 'not_found';
const GENERIC_MESSAGE = 'not found';

export const UNSUPPORTED_TEXT = "Your server doesn't support this yet.";

function isGenericNotFound(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const { code, message } = body as { code?: unknown; message?: unknown };
  return code === GENERIC_CODE && (message === undefined || message === GENERIC_MESSAGE);
}

export function isUnsupported(skew: Skew, status: number, body: unknown): boolean {
  if (skew !== 'server_older') return false;
  if (status === HTTP_NOT_IMPLEMENTED) return true;
  return status === HTTP_NOT_FOUND && isGenericNotFound(body);
}

export function isUnsupportedNow(status: number, body: unknown): boolean {
  return isUnsupported(getSkew(), status, body);
}
