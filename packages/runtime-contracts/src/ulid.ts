import { z } from 'zod';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const ulid = z.string().regex(ULID_PATTERN);

export const SYSTEM_USER_ID = '00000000000000000000000000';

export const userUlid = ulid.refine((id) => id !== SYSTEM_USER_ID, 'must be a user ULID');

export function isUserUlid(id: string): boolean {
  return userUlid.safeParse(id).success;
}
