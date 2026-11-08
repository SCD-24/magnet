import type { ServerResponse } from 'node:http';
import { sendError } from '@magnet/service-kit';
import type { z } from 'zod';

const HTTP_BAD_REQUEST = 400;
const ROOT_FIELD = 'body';

/**
 * Answer 400 `invalid_body` naming the offending fields: unknown keys for
 * `unrecognized_keys` issues, otherwise each path segment; deduplicated, and
 * `body` when no issue has a path.
 * @param res - the response.
 * @param error - the failed zod parse.
 */
export function sendInvalidFields(res: ServerResponse, error: z.ZodError): void {
  const fields = error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : ROOT_FIELD;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
}

/**
 * Validate `raw` against `schema`, answering 400 on failure.
 * @param schema - the zod schema.
 * @param raw - the untrusted value.
 * @param res - the response; receives the 400 when invalid.
 * @returns the parsed data, or undefined after answering 400.
 */
export function parseBody<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  res: ServerResponse,
): T | undefined {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendInvalidFields(res, parsed.error);
  return undefined;
}
