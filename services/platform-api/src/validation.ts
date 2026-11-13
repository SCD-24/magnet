import type { ServerResponse } from 'node:http';
import { sendError } from '@magnet/service-kit';
import { ZodError } from 'zod';
import type { z } from 'zod';

const HTTP_BAD_REQUEST = 400;
const ROOT_FIELD = 'body';

const isArraySize = (i: z.core.$ZodIssue): boolean => i.code === 'too_big' && i.origin === 'array';
const isUnder = (path: PropertyKey[], prefix: PropertyKey[]): boolean =>
  prefix.every((segment, k) => path[k] === segment);

/**
 * `issues` in zod 3's order: zod 3 reported an array's size before its items' issues, while
 * `zod3MaxItems` reports it after them. Keeps error messages and field order as under zod 3.
 * @param issues - the failed parse's issues.
 * @returns the same issues, each array size issue moved ahead of its items' issues.
 */
export function inZod3Order(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  const ordered: z.core.$ZodIssue[] = [];
  for (const issue of issues) {
    const at = isArraySize(issue) ? ordered.findIndex((o) => isUnder(o.path, issue.path)) : -1;
    ordered.splice(at === -1 ? ordered.length : at, 0, issue);
  }
  return ordered;
}

/**
 * Answer 400 `invalid_body` naming the offending fields: unknown keys for
 * `unrecognized_keys` issues, otherwise each path segment; deduplicated, and
 * `body` when no issue has a path.
 * @param res - the response.
 * @param error - the failed zod parse.
 */
export function sendInvalidFields(res: ServerResponse, error: z.ZodError): void {
  const fields = inZod3Order(error.issues).flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : ROOT_FIELD;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
}

/** Issue codes after which zod 3 aborted the object and skipped its refinement. */
const ZOD3_ABORTING_CODES: ReadonlySet<string> = new Set([
  'invalid_type',
  'invalid_value',
  'invalid_union',
]);

/** zod 3 skipped an object refinement after a type mismatch (except a failed `.int()`), bad enum/literal value or failed union. */
const zod3RunsRefinement = (i: z.core.$ZodIssue): boolean =>
  !ZOD3_ABORTING_CODES.has(i.code) || (i.code === 'invalid_type' && i.expected === 'int');

/**
 * `schema.safeParse(raw)` followed by an object-level `refinement`, run when zod 3 ran a
 * `.refine`/`.superRefine` chained on `schema`: on success and after dirty issues (failed
 * min/max/int checks, refinements, unknown keys), not after a type mismatch, bad enum/literal
 * value or failed union. zod 4 also skips it after a failed `.int()`, which would drop the
 * refinement's field from the error body.
 * @param schema - the object schema without the refinement.
 * @param refinement - parses the raw object; its issues are appended after the schema's.
 * @param raw - the untrusted value.
 * @returns the schema's result, failed with the refinement's issues appended.
 */
export function safeParseZod3Refined<T>(
  schema: z.ZodType<T>,
  refinement: z.ZodType,
  raw: unknown,
): z.ZodSafeParseResult<T> {
  const parsed = schema.safeParse(raw);
  const issues = parsed.success ? [] : parsed.error.issues;
  if (!issues.every(zod3RunsRefinement)) return parsed;
  const refined = refinement.safeParse(raw);
  if (refined.success) return parsed;
  const error = new ZodError([...issues, ...refined.error.issues]) as z.ZodError<T>;
  return { success: false, error };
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
