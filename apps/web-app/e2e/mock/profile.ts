import { UpdateAgentProfile } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { consumeTarget } from './faults.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
} from './http.js';

/** The agent fields the profile PATCH reads and changes. */
interface ProfileAgent {
  id: string;
  version?: number | null;
  title?: string;
  description?: string;
  instructions?: string;
}

type Outcome = [number, unknown];

function parseProfile(raw: string): UpdateAgentProfile | undefined {
  try {
    const parsed = UpdateAgentProfile.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function staleBody(agent: ProfileAgent): Outcome {
  return [STATUS_CONFLICT, { code: 'version_conflict', message: 'version_conflict', agent }];
}

function resolveProfile<T extends ProfileAgent>(
  current: T,
  body: UpdateAgentProfile,
  save: (agent: T) => void,
): Outcome {
  if (body.expected_version !== current.version) return staleBody(current);
  const { title = current.title, description = current.description } = body;
  const { instructions = current.instructions } = body;
  const next = {
    ...current,
    title,
    description,
    instructions,
    version: (current.version ?? 0) + 1,
  };
  save(next);
  return [STATUS_OK, next];
}

/** The agent as another writer left it: a newer version with another description. */
function otherWriter<T extends ProfileAgent>(current: T, save: (agent: T) => void): Outcome {
  const winner = {
    ...current,
    version: (current.version ?? 0) + 1,
    description: 'Changed elsewhere',
  };
  save(winner);
  return staleBody(winner);
}

/**
 * Handles PATCH /v1/agents/:id: changes title, description and/or instructions when
 * expected_version is current (answers the saved agent with its bumped version) and answers 409
 * version_conflict with the stored agent otherwise. The 'agent-profile' fault target fails it
 * (500), delays it, or with mode 'conflict' answers one 409 after another writer's change.
 * @param req - the request.
 * @param res - the response.
 * @param current - the stored agent, undefined when it is not listed.
 * @param save - stores the changed agent.
 */
export async function handleProfilePatch<T extends ProfileAgent>(
  req: IncomingMessage,
  res: ServerResponse,
  current: T | undefined,
  save: (agent: T) => void,
): Promise<void> {
  const body = parseProfile(await readBody(req));
  const fault = consumeTarget('agent-profile');
  if (!current) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else if (!body) sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  else if (fault === 'conflict') sendJson(res, ...otherWriter(current, save));
  else if (fault && 'status' in fault) sendJson(res, fault.status, fault.body);
  else if (fault)
    setTimeout(() => sendJson(res, ...resolveProfile(current, body, save)), fault.delayMs);
  else sendJson(res, ...resolveProfile(current, body, save));
}
