import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { GrantMode, Principals } from '@magnet/guard-proto';
import type { AgentPrincipalSchema, Grant, ListGrantsResponseSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ulid = z.string().regex(ULID_PATTERN, 'must be a ULID');
const requestSchema = z.object({ userId: ulid, agentId: ulid });

const MODES: Record<string, GrantMode> = {
  allow: GrantMode.ALLOW,
  approve: GrantMode.APPROVE,
  deny: GrantMode.DENY,
};

interface AgentRow {
  id: string;
  owner_id: string;
  status: string | null;
  active_definition_version: number | null;
}

interface GrantRow {
  tool_id: string | null;
  mode: string;
  limits: unknown;
}

function parseRequest(req: { userId: string; agentId: string }): z.infer<typeof requestSchema> {
  const parsed = requestSchema.safeParse(req);
  if (!parsed.success) {
    throw new ConnectError(
      parsed.error.issues.map((i) => i.message).join('; '),
      Code.InvalidArgument,
    );
  }
  return parsed.data;
}

async function findAgent(client: pg.PoolClient, agentId: string): Promise<AgentRow> {
  const res = await client.query<AgentRow>(
    'SELECT id, owner_id, status, active_definition_version FROM registry.agent WHERE id = $1',
    [agentId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new ConnectError('agent not found', Code.NotFound);
  }
  return row;
}

function toGrant(row: GrantRow): Grant {
  const limits = new TextEncoder().encode(JSON.stringify(row.limits ?? null));
  return {
    $typeName: 'guard.v1.Grant',
    toolId: row.tool_id ?? '',
    mode: MODES[row.mode] ?? GrantMode.UNSPECIFIED,
    limitsJson: limits,
  };
}

type PrincipalRequest = { userId: string; agentId: string };
type PrincipalInit = MessageInitShape<typeof AgentPrincipalSchema>;
type GrantsInit = MessageInitShape<typeof ListGrantsResponseSchema>;

/** Principals RPC handler implementations. */
export interface PrincipalsHandlers {
  getAgentPrincipal: (req: PrincipalRequest) => Promise<PrincipalInit>;
  listGrants: (req: PrincipalRequest) => Promise<GrantsInit>;
}

/**
 * Build the Principals RPC handlers backed by Postgres (RLS-scoped per user).
 * @param pool - pg pool used for all queries.
 * @returns handler implementations for the Principals service.
 */
export function createPrincipalsHandlers(pool: pg.Pool): PrincipalsHandlers {
  return {
    async getAgentPrincipal(req) {
      const { userId, agentId } = parseRequest(req);
      const row = await withUserContext(pool, userId, (c) => findAgent(c, agentId));
      return {
        agentId: row.id,
        userId: row.owner_id,
        status: row.status ?? '',
        activeDefinitionVersion:
          row.active_definition_version === null ? '' : String(row.active_definition_version),
      };
    },
    async listGrants(req) {
      const { userId, agentId } = parseRequest(req);
      const rows = await withUserContext(pool, userId, (c) => selectGrants(c, agentId, userId));
      return { grants: rows.map(toGrant) };
    },
  };
}

async function selectGrants(
  client: pg.PoolClient,
  agentId: string,
  userId: string,
): Promise<GrantRow[]> {
  await findAgent(client, agentId);
  const res = await client.query<GrantRow>(
    'SELECT tool_id, mode, limits FROM policy."grant" WHERE agent_id = $1 AND user_id = $2',
    [agentId, userId],
  );
  return res.rows;
}

/**
 * Register the Principals service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 */
export function registerPrincipals(router: ConnectRouter, pool: pg.Pool): void {
  router.service(Principals, createPrincipalsHandlers(pool));
}
