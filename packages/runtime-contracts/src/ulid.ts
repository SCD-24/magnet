import { z } from 'zod';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Zod schema of a ULID string. */
export const ulid = z.string().regex(ULID_PATTERN);

/** Reserved system user id (all zeros; mirrors @magnet/db SYSTEM_USER_ID); never a real tenant. */
const SYSTEM_USER_ID = '00000000000000000000000000';

/** Zod schema of a user id: a ULID that is not the reserved system user id. */
export const userUlid = ulid.refine((id) => id !== SYSTEM_USER_ID, 'must be a user ULID');
