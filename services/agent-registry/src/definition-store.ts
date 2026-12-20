import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import type { DefinitionSchema, DeploymentSchema } from '@magnet/guard-proto';
import type { FirstPartyActionRenames } from '@magnet/api-contract';
import type pg from 'pg';
import { newId, notFound } from './common.js';
import { syncFirstPartyGrants } from './first-party-grants.js';
import type { AgentSpec } from './spec/validate.js';

export type DefinitionInit = MessageInitShape<typeof DefinitionSchema>;
export type DeploymentInit = MessageInitShape<typeof DeploymentSchema>;

export interface DefinitionRow {
  agent_id: string;
  version: number;
  spec: AgentSpec;
  risky: boolean;
  created_at: Date | null;
}

export interface DeploymentRow {
  id: string;
  agent_id: string;
  version: number;
  kind: string;
  previous_version: number | null;
  eval_status: string;
}

export const DEF_COLUMNS = 'agent_id, version, spec, risky, created_at';
export const DEP_COLUMNS = 'id, agent_id, version, kind, previous_version, eval_status';

export function toDefinition(row: DefinitionRow): DefinitionInit {
  return {
    agentId: row.agent_id,
    version: row.version,
    specJson: new TextEncoder().encode(JSON.stringify(row.spec)),
    risky: row.risky,
    ...(row.created_at === null ? {} : { createdAt: timestampFromDate(row.created_at) }),
  };
}

export function toDeployment(row: DeploymentRow): DeploymentInit {
  return {
    id: row.id,
    agentId: row.agent_id,
    version: row.version,
    kind: row.kind,
    previousVersion: row.previous_version ?? 0,
    evalStatus: row.eval_status,
  };
}

export async function findDefinition(
  client: pg.PoolClient,
  agentId: string,
  version: number,
): Promise<DefinitionRow> {
  const res = await client.query<DefinitionRow>(
    `SELECT ${DEF_COLUMNS} FROM registry.agent_definition WHERE agent_id = $1 AND version = $2`,
    [agentId, version],
  );
  const row = res.rows[0];
  if (row === undefined) throw notFound('definition version');
  return row;
}

export async function insertNextVersion(
  client: pg.PoolClient,
  agentId: string,
  userId: string,
  spec: AgentSpec,
  risky: boolean,
): Promise<DefinitionRow> {
  const latest = await client.query<{ version: number }>(
    'SELECT max(version)::int AS version FROM registry.agent_definition WHERE agent_id = $1',
    [agentId],
  );
  const res = await client.query<DefinitionRow>(
    `INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
     VALUES ($1, $2, $3, now(), $4, $5) RETURNING ${DEF_COLUMNS}`,
    [agentId, (latest.rows[0]?.version ?? 0) + 1, JSON.stringify(spec), userId, risky],
  );
  return res.rows[0] as DefinitionRow;
}

export function requireActive(active: number | null, expected: number): number {
  if (active === null) throw new ConnectError('no_active_definition', Code.FailedPrecondition);
  if (active !== expected) throw new ConnectError('version_conflict', Code.Aborted);
  return active;
}

export async function activate(
  client: pg.PoolClient,
  dep: { agentId: string; ownerId: string; userId: string; version: number },
  kind: 'deploy' | 'rollback',
  previous: number | null,
  evalStatus: string,
  renames?: FirstPartyActionRenames,
): Promise<DeploymentInit> {
  const res = await client.query<DeploymentRow>(
    `INSERT INTO registry.deployment
       (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${DEP_COLUMNS}`,
    [newId(), dep.agentId, dep.ownerId, dep.version, kind, previous, evalStatus, dep.userId],
  );
  await client.query('UPDATE registry.agent SET active_definition_version = $2 WHERE id = $1', [
    dep.agentId,
    dep.version,
  ]);
  await syncFirstPartyGrants(client, dep.agentId, dep.ownerId, dep.version, previous, renames);
  return toDeployment(res.rows[0] as DeploymentRow);
}
