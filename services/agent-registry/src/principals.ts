import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { GrantMode, Principals } from '@magnet/guard-proto';
import type { AgentPrincipalSchema, Grant, ListGrantsResponseSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { ulidSchema, userIdSchema } from './common.js';

const requestSchema = z.object({ userId: userIdSchema, agentId: ulidSchema });

const MODES: Record<string, GrantMode> = {
  allow: GrantMode.ALLOW,
  approve: GrantMode.APPROVE,
  deny: GrantMode.DENY,
};

interface AgentRow {
  id: string;
  owner_id: string;
  handle: string | null;
  status: string | null;
  active_definition_version: number | null;
  can_delegate_to: string[] | null;
}

interface GrantRow {
  tool_id: string | null;
  mode: string;
  limits: unknown;
  /** NULL: legacy grant, every action (#804 rollout). */
  actions: string[] | null;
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
    `SELECT a.id, a.owner_id, a.handle, a.status, a.active_definition_version,
       CASE WHEN jsonb_typeof(d.spec->'collaboration'->'can_delegate_to') = 'array'
         THEN ARRAY(SELECT jsonb_array_elements_text(d.spec->'collaboration'->'can_delegate_to'))
         ELSE ARRAY[]::text[] END AS can_delegate_to
     FROM registry.agent a
     LEFT JOIN registry.agent_definition d
       ON d.agent_id = a.id AND d.version = a.active_definition_version
     WHERE a.id = $1`,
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
    actions: row.actions ?? [],
    hasActions: row.actions !== null,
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
        handle: row.handle ?? '',
        status: row.status ?? '',
        activeDefinitionVersion:
          row.active_definition_version === null ? '' : String(row.active_definition_version),
        canDelegateTo: row.can_delegate_to ?? [],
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
    'SELECT tool_id, mode, limits, actions FROM policy."grant" WHERE agent_id = $1 AND user_id = $2',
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
