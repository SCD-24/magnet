import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { ArchiveAgentQuery } from '@magnet/api-contract';
import { sendError } from '@magnet/service-kit';
import { failRegistry, toAgentJson } from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';
import { sendUpstreamError } from './upstream-errors.js';

const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Registry FailedPrecondition message when the agent is the user's default agent. */
const DEFAULT_AGENT = 'default_agent';

/** Path of the archive endpoint (DELETE); capture 1 is the agent id. */
export const AGENT_ARCHIVE_PATH = /^\/v1\/agents\/([^/]+)$/;

/** The validated `expected_version` query, or undefined after answering 400. */
function parseQuery(q: URLSearchParams, res: ServerResponse): number | undefined {
  const raw = q.get('expected_version');
  const parsed = ArchiveAgentQuery.safeParse(raw === null ? {} : { expected_version: raw });
  if (parsed.success) return parsed.data.expected_version;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_query', 'expected_version must be a positive integer');
  return undefined;
}

/** Answer a stale `expected_version` with 409 carrying the current (still active) agent. */
async function conflict(
  deps: AgentModelDeps,
  ids: { userId: string; agentId: string },
  err: ConnectError,
  res: ServerResponse,
): Promise<void> {
  try {
    const agent = await deps.agents.getAgent({ ...ids, includeArchived: true });
    sendError(res, HTTP_CONFLICT, 'version_conflict', err.rawMessage, {
      agent: toAgentJson(agent),
    });
  } catch (readErr) {
    sendUpstreamError(res, readErr, 'registry_unavailable');
  }
}

/** Map a registry archive failure to its HTTP answer. */
function failArchive(
  deps: AgentModelDeps,
  ids: { userId: string; agentId: string },
  err: unknown,
  res: ServerResponse,
): Promise<void> {
  if (err instanceof ConnectError && err.code === Code.Aborted) {
    return conflict(deps, ids, err, res);
  }
  if (
    err instanceof ConnectError &&
    err.code === Code.FailedPrecondition &&
    err.rawMessage === DEFAULT_AGENT
  ) {
    sendError(res, HTTP_CONFLICT, DEFAULT_AGENT, 'the default agent cannot be archived');
    return Promise.resolve();
  }
  return failRegistry({ deps, ...ids, res }, err);
}

/**
 * Handle `DELETE /v1/agents/:id?expected_version=N`: archive (soft-delete) the caller's agent so it
 * stops receiving messages, routines and mentions. Its definitions, history and handle claim are
 * kept; the agent stays readable with `status: "archived"`. Answers 204 (also for an agent that is
 * already archived, so a retry is safe), 400 `invalid_id`/`invalid_query`, 404 `not_found` for an
 * unknown agent or one owned by another user, 409 `version_conflict` (carrying the current agent)
 * for a stale `expected_version`, 409 `default_agent` for the user's default agent, and 503
 * `agent_admin_unavailable`/`registry_unavailable`.
 * @param deps - registry clients.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param q - query parameters (`expected_version`).
 * @param res - response.
 */
export async function archiveAgent(
  deps: AgentModelDeps,
  userId: string,
  agentId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const admin = deps.agentAdmin;
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const expectedVersion = parseQuery(q, res);
  if (expectedVersion === undefined) return;
  try {
    await admin.archiveAgent({ userId, agentId, expectedVersion });
  } catch (err) {
    return failArchive(deps, { userId, agentId }, err, res);
  }
  res.writeHead(HTTP_NO_CONTENT).end();
}
