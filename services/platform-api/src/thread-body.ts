import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonOr413 } from '@magnet/service-kit';
import type { z } from 'zod';
import { invalidBody, send } from './rooms-http.js';

const MAX_BODY_BYTES = 16384;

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
