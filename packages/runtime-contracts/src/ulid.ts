import { z } from 'zod';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Zod schema of a ULID string. */
export const ulid = z.string().regex(ULID_PATTERN);
