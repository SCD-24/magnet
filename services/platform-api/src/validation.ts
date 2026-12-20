import type { ServerResponse } from 'node:http';
import { sendError } from '@magnet/service-kit';
import { ZodError } from 'zod';
import type { z } from 'zod';

const HTTP_BAD_REQUEST = 400;
const ROOT_FIELD = 'body';

const isArraySize = (i: z.core.$ZodIssue): boolean => i.code === 'too_big' && i.origin === 'array';
const isUnder = (path: PropertyKey[], prefix: PropertyKey[]): boolean =>
  prefix.every((segment, k) => path[k] === segment);

export function inZod3Order(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  const ordered: z.core.$ZodIssue[] = [];
  for (const issue of issues) {
    const at = isArraySize(issue) ? ordered.findIndex((o) => isUnder(o.path, issue.path)) : -1;
    ordered.splice(at === -1 ? ordered.length : at, 0, issue);
  }
  return ordered;
}

export function sendInvalidFields(res: ServerResponse, error: z.ZodError): void {
  const fields = inZod3Order(error.issues).flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : ROOT_FIELD;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
}

const ZOD3_ABORTING_CODES: ReadonlySet<string> = new Set([
  'invalid_type',
  'invalid_value',
  'invalid_union',
]);

const zod3RunsRefinement = (i: z.core.$ZodIssue): boolean =>
  !ZOD3_ABORTING_CODES.has(i.code) || (i.code === 'invalid_type' && i.expected === 'int');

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
