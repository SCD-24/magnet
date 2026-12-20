import { RenameAgentHandle } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
} from './http.js';

interface HandleAgent {
  id: string;
  handle: string;
  status?: string;
}

function parseHandle(raw: string): string | undefined {
  try {
    const parsed = RenameAgentHandle.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.handle.replace(/^@/, '') : undefined;
  } catch {
    return undefined;
  }
}

export async function handleHandlePut<T extends HandleAgent>(
  req: IncomingMessage,
  res: ServerResponse,
  current: T | undefined,
  taken: string[],
  save: (agent: T) => void,
): Promise<void> {
  const handle = parseHandle(await readBody(req));
  if (!current) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (handle === undefined) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  if (current.status === 'archived') return sendJson(res, STATUS_CONFLICT, { code: 'not_active' });
  if (taken.includes(handle)) return sendJson(res, STATUS_CONFLICT, { code: 'handle_taken' });
  const next = { ...current, handle };
  save(next);
  sendJson(res, STATUS_OK, next);
}
