import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  sendJson,
} from './http.js';
import { dropAgentFromRooms } from './rooms.js';

/** An agent as the archive routes see it. */
interface Listed {
  id: string;
  status: string;
  version?: number | null;
}

/** Where the lifecycle routes read the listed agents and the default agent from. */
export interface ArchiveSource {
  agents: () => unknown[];
  defaultAgentId: () => string | undefined;
}

const ARCHIVE_PATH = /^\/v1\/agents\/([^/:]+)$/;
const UNARCHIVE_PATH = /^\/v1\/agents\/([^/:]+):unarchive$/;
const PERMANENT_PATH = /^\/v1\/agents\/([^/:]+)\/permanent$/;

let archived = new Set<string>();
let deleted = new Set<string>();

/** Forgets every archive and delete. */
export function resetArchive(): void {
  archived = new Set();
  deleted = new Set();
}

/**
 * The agent as GET returns it: `status: "archived"` while archived; undefined once deleted.
 * @param agent - the stored agent.
 * @returns the served agent.
 */
export function serve<T extends { id: string }>(agent: T): T | undefined {
  if (deleted.has(agent.id)) return undefined;
  return archived.has(agent.id) ? { ...agent, status: 'archived' } : agent;
}

/**
 * Whether the agent is archived (GET /v1/agents leaves it out unless include_archived=true).
 * @param agent - a served agent.
 * @returns true when archived.
 */
export function isArchived(agent: { id: string }): boolean {
  return archived.has(agent.id);
}

function find(source: ArchiveSource, id: string): Listed | undefined {
  return (source.agents() as Listed[]).find((agent) => agent.id === id);
}

function staleVersion(agent: Listed, url: URL): boolean {
  const expected = Number(url.searchParams.get('expected_version'));
  return expected !== (agent.version ?? 0);
}

function conflict(res: ServerResponse, agent: Listed): void {
  sendJson(res, STATUS_CONFLICT, { code: 'version_conflict', message: 'stale', agent });
}

function archive(res: ServerResponse, url: URL, id: string, source: ArchiveSource): void {
  const agent = find(source, id);
  if (!agent) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (staleVersion(agent, url)) return conflict(res, agent);
  if (id === source.defaultAgentId())
    return sendJson(res, STATUS_CONFLICT, { code: 'default_agent' });
  archived.add(id);
  res.writeHead(STATUS_NO_CONTENT).end();
}

function unarchive(res: ServerResponse, url: URL, id: string, source: ArchiveSource): void {
  const agent = find(source, id);
  if (!agent) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (staleVersion(agent, url)) return conflict(res, agent);
  archived.delete(id);
  sendJson(res, STATUS_OK, { modelClass: 'general', ...find(source, id) });
}

function purge(res: ServerResponse, id: string, source: ArchiveSource): void {
  const agent = find(source, id);
  if (!agent) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (!archived.has(id)) return sendJson(res, STATUS_CONFLICT, { code: 'not_archived' });
  deleted.add(id);
  archived.delete(id);
  dropAgentFromRooms(id);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Serves the agent lifecycle routes: DELETE /v1/agents/:id?expected_version=N (archive; 409
 * `version_conflict` with the current agent, 409 `default_agent` for the first agent),
 * POST /v1/agents/:id:unarchive?expected_version=N and DELETE /v1/agents/:id/permanent (409
 * `not_archived` unless archived; the agent leaves GET /v1/agents and every room).
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @param source - the listed agents and the default agent.
 * @returns true when the route belongs to the lifecycle.
 */
export function handleLifecycle(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  source: ArchiveSource,
): boolean {
  const id = (match: RegExpExecArray | null): string | undefined =>
    match ? decodeURIComponent(match[1] as string) : undefined;
  const remove = req.method === 'DELETE' ? id(PERMANENT_PATH.exec(url.pathname)) : undefined;
  const soft = req.method === 'DELETE' ? id(ARCHIVE_PATH.exec(url.pathname)) : undefined;
  const restore = req.method === 'POST' ? id(UNARCHIVE_PATH.exec(url.pathname)) : undefined;
  if (remove !== undefined) purge(res, remove, source);
  else if (soft !== undefined) archive(res, url, soft, source);
  else if (restore !== undefined) unarchive(res, url, restore, source);
  return [remove, soft, restore].some((matched) => matched !== undefined);
}
