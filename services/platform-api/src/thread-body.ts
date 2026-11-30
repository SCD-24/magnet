import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonOr413 } from '@magnet/service-kit';
import type { z } from 'zod';
import { invalidBody, send } from './rooms-http.js';

/** Largest accepted thread route body: a 2000-character goal and its envelope fit. */
const MAX_BODY_BYTES = 16384;

/**
 * Read and validate a thread route's JSON body; undefined after answering 413 or 400.
 * @param req - request.
 * @param res - response.
 * @param schema - body contract.
 * @param empty - value an absent body stands for; undefined means a body is required.
 */
export async function readThreadBody<T>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: z.ZodType<T>,
  empty?: unknown,
): Promise<T | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = schema.safeParse(raw === undefined ? empty : raw);
  if (parsed.success) return parsed.data;
  send(res, invalidBody(parsed.error));
  return undefined;
}
