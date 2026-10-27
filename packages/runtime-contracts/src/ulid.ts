import { z } from 'zod';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Zod schema of a ULID string. */
export const ulid = z.string().regex(ULID_PATTERN);

/**
 * Reserved all-zero id for the server-side catalogue context (rows with no
 * owning user, e.g. first-party tools). It is NEVER a real user: no request or
 * token may ever produce it.
 */
export const SYSTEM_USER_ID = '00000000000000000000000000';

/** Zod schema of a user id: a ULID that is not the reserved system user id. */
export const userUlid = ulid.refine((id) => id !== SYSTEM_USER_ID, 'must be a user ULID');

/** True when `id` is a valid ULID that is not the reserved system user id (what `userUlid` accepts). */
export function isUserUlid(id: string): boolean {
  return userUlid.safeParse(id).success;
}
