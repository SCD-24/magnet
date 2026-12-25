import { Code, ConnectError } from '@connectrpc/connect';
import { isUserUlid, SYSTEM_USER_ID } from '@magnet/db';
import { monotonicFactory } from 'ulid';
import { z } from 'zod';

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export const ulidSchema = z.string().regex(ULID_PATTERN, 'must be a ULID');

export const userIdSchema = z.string().superRefine((id, ctx) => {
  if (isUserUlid(id)) return;
  ctx.addIssue({
    code: 'custom',
    message: id === SYSTEM_USER_ID ? 'must be a user ULID' : 'must be a ULID',
  });
});

export const newId = monotonicFactory();

export function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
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

export const pageSchema = z.object({
  pageSize: z.number().int().min(0).max(MAX_PAGE_SIZE),
  pageToken: z.string().regex(/^([0-7][0-9A-HJKMNP-TV-Z]{25})?$/, 'invalid page token'),
});

export function effectivePageSize(requested: number): number {
  return requested === 0 ? DEFAULT_PAGE_SIZE : requested;
}

export function paginate<T extends { id: string }>(
  rows: T[],
  size: number,
): { page: T[]; next: string } {
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  return { page, next: rows.length > size && last !== undefined ? last.id : '' };
}

export function notFound(what: string): ConnectError {
  return new ConnectError(`${what} not found`, Code.NotFound);
}
