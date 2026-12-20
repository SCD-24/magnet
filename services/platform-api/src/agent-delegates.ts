import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { PutAgentDelegatesRequest } from '@magnet/api-contract';
import type { AgentDelegateTarget, AgentDelegatesResponse } from '@magnet/api-contract';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { failRegistry } from './agent-model.js';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

export const AGENT_DELEGATES_PATH = /^\/v1\/agents\/([^/]+)\/delegates$/;

export interface AgentDelegatesDeps {
  agents: Client<typeof Agents>;
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
}

type FullDeps = AgentDelegatesDeps & { agentAdmin: Client<typeof AgentAdmin> };

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const specDelegates = z.object({
  collaboration: z.object({ can_delegate_to: z.array(z.string()).default([]) }).prefault({}),
});

export function isAgentDelegatesRoute(method: string | undefined, path: string): boolean {
  return AGENT_DELEGATES_PATH.test(path) && (method === 'GET' || method === 'PUT');
}

const notFound = (res: ServerResponse): void =>
  sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');

async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutAgentDelegatesRequest | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  return parseBody(PutAgentDelegatesRequest, raw, res);
}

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
