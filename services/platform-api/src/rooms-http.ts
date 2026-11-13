import type { IncomingMessage, ServerResponse } from 'node:http';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { inZod3Order } from './validation.js';

/** Result of a room handler: a status and, except for 204, a JSON body. */
export interface Outcome {
  status: number;
  body?: unknown;
}

export const HTTP_OK = 200;
export const HTTP_CREATED = 201;
export const HTTP_NO_CONTENT = 204;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_NOT_FOUND = 404;
export const HTTP_CONFLICT = 409;
/** Largest accepted request body, in bytes (a create carries at most 8 ids and a title). */
const MAX_BODY_BYTES = 8192;
/** Crockford base32 ULID; the first char is 0-7 because a ULID is 128 bits. */
export const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Build an error outcome `{...extra, code, message}`.
 * @param status - HTTP status.
 * @param code - machine-readable error code.
 * @param message - human-readable message.
 * @param extra - additional body fields.
 */
export const fail = (
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Outcome => ({ status, body: { ...extra, code, message } });

/** A 404 for a missing (or another user's) room. */
export const roomNotFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'room not found');
/** A 404 for a missing (or another user's) agent. */
export const agentNotFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'agent not found');

/**
 * A 400 for a malformed id in the path.
 * @param what - which id (`room` or `agent`).
 */
export const invalidId = (what: string): Outcome =>
  fail(HTTP_BAD_REQUEST, 'invalid_id', `invalid ${what} id`);

/**
 * A 400 `invalid_argument` listing the fields zod rejected.
 * @param error - validation error.
 */
export function invalidBody(error: z.ZodError): Outcome {
  const fields: Record<string, string[]> = {};
  for (const issue of inZod3Order(error.issues)) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : 'body';
    (fields[key] ??= []).push(issue.message);
  }
  const detail = Object.keys(fields).join(', ');
  return fail(HTTP_BAD_REQUEST, 'invalid_argument', `invalid fields: ${detail}`, { fields });
}

/**
 * A 400 for one field.
 * @param field - field name.
 * @param message - what is wrong with it.
 */
export function invalidField(field: string, message: string): Outcome {
  return invalidBody(new z.ZodError([{ code: 'custom', path: [field], message }]));
}

/**
 * Read the JSON body; malformed JSON yields undefined (and then fails validation).
 * @param req - request.
 * @param maxBytes - body size limit; larger bodies throw BodyTooLargeError (default 8192).
 */
export async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  try {
    return await readJsonBody(req, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
}

/**
 * Write an outcome to the response.
 * @param res - response.
 * @param out - what to send.
 */
export function send(res: ServerResponse, out: Outcome): void {
  if (out.status === HTTP_NO_CONTENT) {
    res.writeHead(HTTP_NO_CONTENT);
    res.end();
  } else if (out.status >= HTTP_BAD_REQUEST) {
    const { code, message, ...extra } = out.body as { code: string; message: string };
    sendError(res, out.status, code, message, extra);
  } else {
    sendJson(res, out.status, out.body);
  }
}
