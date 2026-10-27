import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import type { DefinitionSchema, DeploymentSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { newId, notFound } from './common.js';
import { syncFirstPartyGrants } from './first-party-grants.js';
import type { AgentSpec } from './spec/validate.js';

/** Definition message init shape. */
export type DefinitionInit = MessageInitShape<typeof DefinitionSchema>;
/** Deployment message init shape. */
export type DeploymentInit = MessageInitShape<typeof DeploymentSchema>;

/** A registry.agent_definition row. */
export interface DefinitionRow {
  agent_id: string;
  version: number;
  spec: AgentSpec;
  risky: boolean;
  created_at: Date | null;
}

/** A registry.deployment row. */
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

/**
 * Map a definition row to its message.
 * @param row - definition row.
 * @returns the Definition init.
 */
export function toDefinition(row: DefinitionRow): DefinitionInit {
  return {
    agentId: row.agent_id,
    version: row.version,
    specJson: new TextEncoder().encode(JSON.stringify(row.spec)),
    risky: row.risky,
    ...(row.created_at === null ? {} : { createdAt: timestampFromDate(row.created_at) }),
  };
}

/**
 * Map a deployment row to its message.
 * @param row - deployment row.
 * @returns the Deployment init.
 */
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

/**
 * Load one definition version.
 * @param client - scoped client.
 * @param agentId - agent id.
 * @param version - definition version.
 * @returns the row.
 */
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

/**
 * Insert the next immutable definition version (caller holds the agent row lock).
 * @param client - scoped client.
 * @param agentId - agent id.
 * @param userId - acting user.
 * @param spec - the new spec.
 * @param risky - whether the change is eval-gated.
 * @returns the new row.
 */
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

/**
 * Check the caller's expected version against the agent's active one.
 * @param active - the agent's active definition version.
 * @param expected - the version the caller last saw.
 * @returns the active version.
 * @throws ConnectError FailedPrecondition no_active_definition, or Aborted version_conflict.
 */
export function requireActive(active: number | null, expected: number): number {
  if (active === null) throw new ConnectError('no_active_definition', Code.FailedPrecondition);
  if (active !== expected) throw new ConnectError('version_conflict', Code.Aborted);
  return active;
}

/**
 * Decide the eval status for deploying a definition; throws when the deploy is refused.
 * @param client - scoped client.
 * @param def - the definition to deploy.
 * @param acknowledge - the caller accepts deploying an unevaluated risky version.
 * @returns the deployment eval_status.
 * @throws ConnectError FailedPrecondition eval_failed or eval_required.
 */
export async function evalStatusFor(
  client: pg.PoolClient,
  def: DefinitionRow,
  acknowledge: boolean,
): Promise<string> {
  const res = await client.query<{ passed: boolean }>(
    'SELECT passed FROM registry.definition_eval WHERE agent_id = $1 AND version = $2',
    [def.agent_id, def.version],
  );
  const evalRow = res.rows[0];
  if (evalRow?.passed === false) {
    throw new ConnectError('eval_failed', Code.FailedPrecondition);
  }
  if (!def.risky) return 'not_required';
  if (evalRow !== undefined) return 'passed';
  if (!acknowledge) throw new ConnectError('eval_required', Code.FailedPrecondition);
  return 'acknowledged_unevaluated';
}

/**
 * Record a deployment and make its version the agent's active one.
 * @param client - scoped client.
 * @param dep - agent, owner, acting user and version to activate.
 * @param dep.agentId - agent id.
 * @param dep.ownerId - agent owner.
 * @param dep.userId - acting user.
 * @param dep.version - version to activate.
 * @param kind - deploy or rollback.
 * @param previous - the previously active version.
 * @param evalStatus - eval status of the deployment.
 * @returns the Deployment init.
 */
export async function activate(
  client: pg.PoolClient,
  dep: { agentId: string; ownerId: string; userId: string; version: number },
  kind: 'deploy' | 'rollback',
  previous: number | null,
  evalStatus: string,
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
  await syncFirstPartyGrants(client, dep.agentId, dep.ownerId, dep.version, previous);
  return toDeployment(res.rows[0] as DeploymentRow);
}
