import { z } from 'zod';

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const ulid = z.string().regex(ULID_PATTERN);

export const SYSTEM_USER_ID = '00000000000000000000000000';

export const userUlid = ulid.refine((id) => id !== SYSTEM_USER_ID, 'must be a user ULID');

export function isUlid(id: string): boolean {
  return ULID_PATTERN.test(id);
}

export function isUserUlid(id: string): boolean {
  return userUlid.safeParse(id).success;
}

export function isIanaTimeZone(value: string): boolean {
  if (value.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
