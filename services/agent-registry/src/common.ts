import { Code, ConnectError } from '@connectrpc/connect';
import { isUserUlid, SYSTEM_USER_ID } from '@magnet/db';
import { monotonicFactory } from 'ulid';
import { z } from 'zod';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Default list page size. */
export const DEFAULT_PAGE_SIZE = 50;
/** Maximum list page size. */
export const MAX_PAGE_SIZE = 100;

/** Zod schema for a ULID string. */
export const ulidSchema = z.string().regex(ULID_PATTERN, 'must be a ULID');

/**
 * Zod schema for a user id: a ULID that is not the reserved system user (all zeros), which
 * withUserContext refuses. Use for every `userId` field; other ids stay on ulidSchema.
 */
export const userIdSchema = z.string().superRefine((id, ctx) => {
  if (isUserUlid(id)) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: id === SYSTEM_USER_ID ? 'must be a user ULID' : 'must be a ULID',
  });
});

/** Generate a monotonically increasing ULID. */
export const newId = monotonicFactory();

/**
 * Parse `input` with `schema`, mapping failures to InvalidArgument.
 * @param schema - zod schema.
 * @param input - raw request fields.
 * @returns the parsed value.
 */
export function parseInput<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ConnectError(
      parsed.error.issues
        .map((i) => (i.path.length === 0 ? i.message : `${i.path.join('.')} ${i.message}`))
        .join('; '),
      Code.InvalidArgument,
    );
  }
  return parsed.data;
}

/** Zod schema for pagination fields (page_size 0 means default). */
export const pageSchema = z.object({
  pageSize: z.number().int().min(0).max(MAX_PAGE_SIZE),
  pageToken: z.string().regex(/^([0-7][0-9A-HJKMNP-TV-Z]{25})?$/, 'invalid page token'),
});

/**
 * Resolve a requested page size to the effective size.
 * @param requested - requested size (0 = default).
 * @returns the page size to use.
 */
export function effectivePageSize(requested: number): number {
  return requested === 0 ? DEFAULT_PAGE_SIZE : requested;
}

/**
 * Split an over-fetched (size + 1) page into rows and the next page token.
 * @param rows - rows fetched with limit size + 1, ordered by id.
 * @param size - effective page size.
 * @returns the page rows and the token (last id) or empty on the final page.
 */
export function paginate<T extends { id: string }>(
  rows: T[],
  size: number,
): { page: T[]; next: string } {
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  return { page, next: rows.length > size && last !== undefined ? last.id : '' };
}

/**
 * Build a NotFound error.
 * @param what - description of the missing thing.
 * @returns ConnectError with code NotFound.
 */
export function notFound(what: string): ConnectError {
  return new ConnectError(`${what} not found`, Code.NotFound);
}
