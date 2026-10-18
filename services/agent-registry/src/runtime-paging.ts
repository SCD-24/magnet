import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './common.js';

/** Encode the last handle of a page as an opaque page token. */
export function encodeToken(handle: string): string {
  return Buffer.from(handle, 'utf8').toString('base64url');
}

/** Decode a page token back to the handle it follows ('' for the first page). */
export function decodeToken(token: string): string {
  if (token === '') return '';
  return Buffer.from(token, 'base64url').toString('utf8');
}

/** The page size to use for a requested one: default when unset, capped at the maximum. */
export function pageSizeOf(requested: number): number {
  if (requested <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(requested, MAX_PAGE_SIZE);
}
