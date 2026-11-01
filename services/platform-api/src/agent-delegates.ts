import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { PutAgentDelegatesRequest } from '@magnet/api-contract';
import type { AgentDelegateTarget, AgentDelegatesResponse } from '@magnet/api-contract';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { failRegistry } from './agent-model.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the agent delegates endpoint (GET, PUT); capture 1 is the agent id. */
export const AGENT_DELEGATES_PATH = /^\/v1\/agents\/([^/]+)\/delegates$/;

/** Dependencies of the agent delegates endpoints. */
export interface AgentDelegatesDeps {
  /** Registry Agents client, used to confirm ownership and resolve target handles. */
  agents: Client<typeof Agents>;
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL (routes answer 503). */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
}

type FullDeps = AgentDelegatesDeps & { agentAdmin: Client<typeof AgentAdmin> };

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;
const HTTP_UNAVAILABLE = 503;
/** Room for 8 ids plus the other keys. */
const MAX_BODY_BYTES = 4096;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** The `collaboration.can_delegate_to` of a stored definition spec. */
const specDelegates = z.object({
  collaboration: z.object({ can_delegate_to: z.array(z.string()).default([]) }).default({}),
});

/**
 * Whether a request is one of the agent delegates routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentDelegatesRoute(method: string | undefined, path: string): boolean {
  return AGENT_DELEGATES_PATH.test(path) && (method === 'GET' || method === 'PUT');
}

const notFound = (res: ServerResponse): void =>
  sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');

async function readBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (!(err instanceof BodyTooLargeError)) return undefined;
    sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
    return null;
  }
}

async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutAgentDelegatesRequest | undefined> {
  const raw = await readBody(req, res);
  if (raw === null) return undefined;
  const parsed = PutAgentDelegatesRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : 'body';
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
}

/** Targets with their handles; a target that no longer exists is left out. */
async function resolveTargets(
  agents: Client<typeof Agents>,
  userId: string,
  ids: string[],
): Promise<AgentDelegateTarget[]> {
  const found = await Promise.all(
    ids.map(async (agentId) => {
      try {
        const a = await agents.getAgent({ userId, agentId });
        return { agent_id: agentId, handle: a.handle };
      } catch (err) {
        if (err instanceof ConnectError && err.code === Code.NotFound) return undefined;
        throw err;
      }
    }),
  );
  return found.filter((t): t is AgentDelegateTarget => t !== undefined);
}

async function respond(
  deps: FullDeps,
  c: { userId: string; agentId: string; version: number; ids: string[]; res: ServerResponse },
): Promise<void> {
  const targets = await resolveTargets(deps.agents, c.userId, c.ids);
  const body: AgentDelegatesResponse = {
    agent_id: c.agentId,
    version: c.version,
    can_delegate_to: targets,
  };
  sendJson(c.res, HTTP_OK, body);
}

async function getDelegates(
  deps: FullDeps,
  c: { userId: string; agentId: string; res: ServerResponse },
): Promise<void> {
  const { userId, agentId, res } = c;
  try {
    await deps.agents.getAgent({ userId, agentId });
    const def = await deps.agentAdmin.getDefinition({ userId, agentId, version: 0 });
    const spec = specDelegates.parse(JSON.parse(new TextDecoder().decode(def.specJson)));
    await respond(deps, { ...c, version: def.version, ids: spec.collaboration.can_delegate_to });
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return notFound(res);
    sendUpstreamError(res, err, 'registry_unavailable');
  }
}

async function putDelegates(
  deps: FullDeps,
  c: { userId: string; agentId: string; req: IncomingMessage; res: ServerResponse },
): Promise<void> {
  const { userId, agentId, req, res } = c;
  const input = await parsePut(req, res);
  if (input === undefined) return;
  try {
    const r = await deps.agentAdmin.setDelegationTargets({
      userId,
      agentId,
      expectedVersion: input.expected_version,
      canDelegateTo: input.can_delegate_to,
    });
    const version = r.definition?.version ?? r.agent?.activeDefinitionVersion ?? 0;
    await respond(deps, { userId, agentId, res, version, ids: input.can_delegate_to });
  } catch (err) {
    await failRegistry({ deps, userId, agentId, res }, err);
  }
}

/**
 * Handle `GET|PUT /v1/agents/:id/delegates`: read and replace the agents this agent may delegate
 * tasks to. GET lists the active definition's `collaboration.can_delegate_to` with handles
 * (404 for an unknown or another user's agent). PUT saves a new definition version through the
 * registry (400 for a bad body or ids the registry rejects, 409 `version_conflict` with the
 * agent, 404). 503 when registry admin is not configured.
 */
async function handleAgentDelegates(
  deps: AgentDelegatesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const { agentAdmin } = deps;
  if (agentAdmin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  const agentId = AGENT_DELEGATES_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const full = { ...deps, agentAdmin };
  if (req.method === 'PUT') return putDelegates(full, { userId, agentId, req, res });
  return getDelegates(full, { userId, agentId, res });
}

/**
 * Route a request to the agent delegates handlers.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a delegates route.
 */
export function dispatchAgentDelegates(
  deps: AgentDelegatesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentDelegatesRoute(req.method, path)) return null;
  return handleAgentDelegates(deps, userId, req, path, res);
}
