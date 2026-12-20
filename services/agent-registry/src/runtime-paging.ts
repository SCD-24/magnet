import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './common.js';

export function encodeToken(handle: string): string {
  return Buffer.from(handle, 'utf8').toString('base64url');
}

export function decodeToken(token: string): string {
  if (token === '') return '';
  return Buffer.from(token, 'base64url').toString('utf8');
}

export function pageSizeOf(requested: number): number {
  if (requested <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(requested, MAX_PAGE_SIZE);
}
