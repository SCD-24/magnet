import type { IncomingMessage, ServerResponse } from 'node:http';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { inZod3Order } from './validation.js';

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
const MAX_BODY_BYTES = 8192;
export const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const fail = (
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Outcome => ({ status, body: { ...extra, code, message } });

export const roomNotFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'room not found');
export const agentNotFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'agent not found');

export const invalidId = (what: string): Outcome =>
  fail(HTTP_BAD_REQUEST, 'invalid_id', `invalid ${what} id`);

export function invalidBody(error: z.ZodError): Outcome {
  const fields: Record<string, string[]> = {};
  for (const issue of inZod3Order(error.issues)) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : 'body';
    (fields[key] ??= []).push(issue.message);
  }
  const detail = Object.keys(fields).join(', ');
  return fail(HTTP_BAD_REQUEST, 'invalid_argument', `invalid fields: ${detail}`, { fields });
}

export function invalidField(field: string, message: string): Outcome {
  return invalidBody(new z.ZodError([{ code: 'custom', path: [field], message }]));
}

export async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  try {
    return await readJsonBody(req, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
}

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
