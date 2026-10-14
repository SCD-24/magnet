import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { Agents } from '@magnet/guard-proto';
import type pg from 'pg';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Default ListAgents page size. */
export const DEFAULT_PAGE_SIZE = 50;
/** Maximum ListAgents page size. */
export const MAX_PAGE_SIZE = 100;

interface AgentRow {
  id: string;
  handle: string | null;
  status: string | null;
  definition_version: number | null;
  instructions: string | null;
  model_class: string | null;
}

const SELECT_AGENT = `SELECT a.id, a.handle, a.status,
  a.active_definition_version AS definition_version,
  d.spec->>'instructions' AS instructions, d.spec->>'model_class' AS model_class
  FROM registry.agent a
  LEFT JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version`;

function requireUlid(value: string, name: string): void {
  if (!ULID_PATTERN.test(value)) {
    throw new ConnectError(`${name} must be a ULID`, Code.InvalidArgument);
  }
}

function toAgent(row: AgentRow): {
  id: string;
  handle: string;
  status: string;
  definitionVersion: string;
  instructions: string;
  modelClass: string;
} {
  return {
    id: row.id,
    handle: row.handle ?? '',
    status: row.status ?? '',
    definitionVersion: row.definition_version === null ? '' : String(row.definition_version),
    instructions: row.instructions ?? '',
    modelClass: row.model_class ?? '',
  };
}

function encodeToken(handle: string): string {
  return Buffer.from(handle, 'utf8').toString('base64url');
}

function decodeToken(token: string): string {
  if (token === '') return '';
  return Buffer.from(token, 'base64url').toString('utf8');
}

function pageSizeOf(requested: number): number {
  if (requested <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(requested, MAX_PAGE_SIZE);
}

async function one(
  pool: pg.Pool,
  userId: string,
  where: string,
  params: unknown[],
): Promise<ReturnType<typeof toAgent>> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<AgentRow>(`${SELECT_AGENT} WHERE ${where}`, params),
  );
  const row = res.rows[0];
  if (row === undefined) throw new ConnectError('agent not found', Code.NotFound);
  return toAgent(row);
}

async function list(
  pool: pg.Pool,
  req: { userId: string; pageSize: number; pageToken: string },
): Promise<{ agents: ReturnType<typeof toAgent>[]; nextPageToken: string }> {
  requireUlid(req.userId, 'userId');
  const size = pageSizeOf(req.pageSize);
  const after = decodeToken(req.pageToken);
  const res = await withUserContext(pool, req.userId, (c) =>
    c.query<AgentRow>(
      `${SELECT_AGENT} WHERE a.owner_id = $1 AND a.handle > $2 ORDER BY a.handle LIMIT $3`,
      [req.userId, after, size + 1],
    ),
  );
  const page = res.rows.slice(0, size);
  const last = page[page.length - 1];
  const more = res.rows.length > size && last?.handle != null;
  return { agents: page.map(toAgent), nextPageToken: more ? encodeToken(last.handle ?? '') : '' };
}

/**
 * Register the Agents service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers (all reads RLS-scoped per user).
 */
export function registerAgents(router: ConnectRouter, pool: pg.Pool): void {
  router.service(Agents, {
    listAgents: (req) => list(pool, req),
    getAgent(req) {
      requireUlid(req.userId, 'userId');
      requireUlid(req.agentId, 'agentId');
      return one(pool, req.userId, 'a.id = $1 AND a.owner_id = $2', [req.agentId, req.userId]);
    },
    resolveHandle(req) {
      requireUlid(req.userId, 'userId');
      if (req.handle === '') throw new ConnectError('handle is required', Code.InvalidArgument);
      return one(pool, req.userId, 'a.handle = $1 AND a.owner_id = $2', [req.handle, req.userId]);
    },
    getDefaultAgent(req) {
      requireUlid(req.userId, 'userId');
      return one(
        pool,
        req.userId,
        `a.owner_id = $1 AND a.id = (SELECT u.default_agent_id FROM registry."user" u WHERE u.id = $1)`,
        [req.userId],
      );
    },
  });
}
