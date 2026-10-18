import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { IncludeArchivedQuery } from '@magnet/api-contract';
import { sendError, sendJson } from '@magnet/service-kit';
import {
  resolveEffectiveModel,
  toAgentDetailJson,
  toAgentJson,
  type AgentModelDeps,
} from './agent-model.js';
import { sendUpstreamError } from './upstream-errors.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Default page size for agent lists. */
const DEFAULT_AGENT_LIMIT = 50;
/** Maximum page size for agent lists (registry cap). */
export const MAX_AGENT_LIMIT = 100;

function parseAgentLimit(raw: string | null): number | undefined {
  if (raw === null) return DEFAULT_AGENT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return Math.min(Number(raw), MAX_AGENT_LIMIT);
}

/** The validated `include_archived` query (default false), or undefined after answering 400. */
function parseIncludeArchived(q: URLSearchParams, res: ServerResponse): boolean | undefined {
  const parsed = IncludeArchivedQuery.safeParse(q.get('include_archived') ?? 'false');
  if (parsed.success) return parsed.data;
  const message = 'include_archived must be true or false';
  sendError(res, HTTP_BAD_REQUEST, 'invalid_query', message);
  return undefined;
}

/**
 * Handle `GET /v1/agents`: a page of the caller's agents; archived agents are left out unless
 * `include_archived=true`.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param q - query parameters (`limit`, `pageToken`, `include_archived`).
 * @param res - response.
 */
export async function listAgents(
  deps: Pick<AgentModelDeps, 'agents'>,
  userId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const limit = parseAgentLimit(q.get('limit'));
  if (limit === undefined) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_limit', 'limit must be a positive integer');
  }
  const includeArchived = parseIncludeArchived(q, res);
  if (includeArchived === undefined) return;
  const page = await deps.agents.listAgents({
    userId,
    pageSize: limit,
    pageToken: q.get('pageToken') ?? '',
    includeArchived,
  });
  sendJson(res, HTTP_OK, {
    agents: page.agents.map(toAgentJson),
    nextPageToken: page.nextPageToken,
  });
}

/**
 * Handle `GET /v1/agents/:id`. An archived agent stays readable (status "archived") so its history
 * keeps its context.
 * @param deps - registry clients and model gateway.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param res - response.
 */
export async function getAgentRoute(
  deps: AgentModelDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<void> {
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  try {
    const agent = await deps.agents.getAgent({ userId, agentId, includeArchived: true });
    // Only reached once the registry returned the caller's own agent (others are NotFound).
    const effective = await resolveEffectiveModel(deps, userId, agent);
    sendJson(res, HTTP_OK, toAgentDetailJson(agent, effective));
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    }
    sendUpstreamError(res, err, 'registry_unavailable');
  }
}
