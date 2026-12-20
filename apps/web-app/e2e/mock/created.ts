import type { IncomingMessage, ServerResponse } from 'node:http';
import { STATUS_BAD_REQUEST, STATUS_CONFLICT, STATUS_CREATED, readBody, sendJson } from './http.js';

interface CreatedAgent {
  id: string;
  handle: string;
  status: 'active';
  version: number;
  model_provider: string | null;
  model_id: string | null;
}

interface CreateBody {
  handle?: unknown;
  provider?: unknown;
  model?: unknown;
}

const HANDLE = /^@?[a-z0-9-]{3,32}$/;

let created: CreatedAgent[] = [];
let bodies: unknown[] = [];

export function resetCreated(): void {
  created = [];
  bodies = [];
}

export function getCreated(): CreatedAgent[] {
  return created;
}

export function getCreateBodies(): unknown[] {
  return bodies;
}

export function addCreated(handle: string): CreatedAgent {
  const agent = toAgent({}, handle);
  created.push(agent);
  return agent;
}

function parse(raw: string): CreateBody {
  try {
    return JSON.parse(raw || '{}') as CreateBody;
  } catch {
    return {};
  }
}

const bare = (handle: string): string => handle.replace(/^@/, '');

function toAgent(body: CreateBody, handle: string): CreatedAgent {
  return {
    id: `e2e-created-${String(created.length + 1)}`,
    handle: `@${bare(handle)}`,
    status: 'active',
    version: 1,
    model_provider: typeof body.provider === 'string' ? body.provider : null,
    model_id: typeof body.model === 'string' ? body.model : null,
  };
}

export async function handleCreateAgent(
  req: IncomingMessage,
  res: ServerResponse,
  existing: readonly string[],
): Promise<void> {
  const body = parse(await readBody(req));
  bodies.push(body);
  const handle = typeof body.handle === 'string' ? body.handle : '';
  if (!HANDLE.test(handle)) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_handle' });
    return;
  }
  if (existing.some((h) => bare(h) === bare(handle))) {
    sendJson(res, STATUS_CONFLICT, { code: 'handle_taken' });
    return;
  }
  const agent = toAgent(body, handle);
  created.push(agent);
  sendJson(res, STATUS_CREATED, agent);
}
