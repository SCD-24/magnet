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

/** The agent fields the handle PUT reads and changes. */
interface HandleAgent {
  id: string;
  handle: string;
  status?: string;
}

function parseHandle(raw: string): string | undefined {
  try {
    const parsed = RenameAgentHandle.safeParse(JSON.parse(raw));
    // The contract parses to `@<handle>`; the mock stores handles bare, like its seeded agents.
    return parsed.success ? parsed.data.handle.replace(/^@/, '') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Handles PUT /v1/agents/:id/handle: renames the stored agent and answers it (200), 400 for a
 * handle the contract rejects, 404 for an unlisted agent, 409 `not_active` for an archived agent
 * and 409 `handle_taken` when another listed agent already has the handle.
 * @param req - the request.
 * @param res - the response.
 * @param current - the stored agent, undefined when it is not listed.
 * @param taken - handles of every other agent.
 * @param save - stores the renamed agent.
 */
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
