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
const DEFAULT_AGENT = 'default_agent';

export const AGENT_ARCHIVE_PATH = /^\/v1\/agents\/([^/]+)$/;

export function parseQuery(q: URLSearchParams, res: ServerResponse): number | undefined {
  const raw = q.get('expected_version');
  const parsed = ArchiveAgentQuery.safeParse(raw === null ? {} : { expected_version: raw });
  if (parsed.success) return parsed.data.expected_version;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_query', 'expected_version must be a positive integer');
  return undefined;
}

export async function conflict(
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
