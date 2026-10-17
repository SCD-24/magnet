import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import type {
  DefinitionSchema,
  DeploymentSchema,
  SetAgentModelResponseSchema,
  UpdateAgentProfileResponseSchema,
} from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import { newId, notFound, parseInput, ulidSchema } from './common.js';
import { isRisky, parseSpec } from './spec/validate.js';
import type { AgentSpec } from './spec/validate.js';

type DefinitionInit = MessageInitShape<typeof DefinitionSchema>;
type DeploymentInit = MessageInitShape<typeof DeploymentSchema>;
type SetModelInit = MessageInitShape<typeof SetAgentModelResponseSchema>;
type UpdateProfileInit = MessageInitShape<typeof UpdateAgentProfileResponseSchema>;

interface DefinitionRow {
  agent_id: string;
  version: number;
  spec: AgentSpec;
  risky: boolean;
  created_at: Date | null;
}

interface DeploymentRow {
  id: string;
  agent_id: string;
  version: number;
  kind: string;
  previous_version: number | null;
  eval_status: string;
}

const DEF_COLUMNS = 'agent_id, version, spec, risky, created_at';
const DEP_COLUMNS = 'id, agent_id, version, kind, previous_version, eval_status';

const MAX_MODEL_LEN = 256;
const MODEL_PROVIDERS = ['anthropic', 'openai', 'openrouter'];
const base = { userId: ulidSchema, agentId: ulidSchema };
const versionSchema = z.number().int().min(0);
const createSchema = z.object({ ...base, specJson: z.instanceof(Uint8Array) });
const getSchema = z.object({ ...base, version: versionSchema });
const deploySchema = z.object({
  ...base,
  version: z.number().int().min(1),
  acknowledgeUnevaluated: z.boolean(),
});
const rollbackSchema = z.object(base);
const setModelSchema = z
  .object({
    ...base,
    provider: z.string(),
    model: z.string().max(MAX_MODEL_LEN),
    expectedVersion: z.number().int().min(1),
    acknowledge: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if ((v.provider === '') !== (v.model === '')) {
      ctx.addIssue({ code: 'custom', message: 'model_incomplete' });
    } else if (v.provider !== '' && !MODEL_PROVIDERS.includes(v.provider)) {
      ctx.addIssue({ code: 'custom', message: 'unknown_provider' });
    }
  });
// Length limits (name 1-80, instructions <= 32768) are enforced by the spec JSON Schema.
const updateProfileSchema = z
  .object({
    ...base,
    expectedVersion: z.number().int().min(1),
    name: z.string().optional(),
    description: z.string().optional(),
    instructions: z.string().optional(),
  })
  .superRefine((v, ctx) => {
    if ([v.name, v.description, v.instructions].every((f) => f === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'profile_empty' });
    }
  });
const evalSchema = z.object({
  ...base,
  version: z.number().int().min(1),
  passed: z.boolean(),
  reportRef: z.string(),
});

function toDefinition(row: DefinitionRow): DefinitionInit {
  return {
    agentId: row.agent_id,
    version: row.version,
    specJson: new TextEncoder().encode(JSON.stringify(row.spec)),
    risky: row.risky,
    ...(row.created_at === null ? {} : { createdAt: timestampFromDate(row.created_at) }),
  };
}

function toDeployment(row: DeploymentRow): DeploymentInit {
  return {
    id: row.id,
    agentId: row.agent_id,
    version: row.version,
    kind: row.kind,
    previousVersion: row.previous_version ?? 0,
    evalStatus: row.eval_status,
  };
}

async function findDefinition(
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

async function insertNextVersion(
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
 * Create the next immutable definition version (agent row locked to serialize versions).
 * @param client - scoped client.
 * @param req - request.
 * @returns the new Definition.
 */
export async function createDefinitionVersionTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<DefinitionInit> {
  const { userId, agentId, specJson } = parseInput(createSchema, req);
  const spec = parseSpec(specJson);
  const agent = await loadAgent(client, agentId, true);
  const active = agent.active_definition_version;
  const activeSpec =
    active === null ? undefined : (await findDefinition(client, agentId, active)).spec;
  const risky = isRisky(activeSpec, spec);
  return toDefinition(await insertNextVersion(client, agentId, userId, spec, risky));
}

function requireActive(active: number | null, expected: number): number {
  if (active === null) throw new ConnectError('no_active_definition', Code.FailedPrecondition);
  if (active !== expected) throw new ConnectError('version_conflict', Code.Aborted);
  return active;
}

function withModel(spec: AgentSpec, provider: string, id: string): AgentSpec {
  const next: AgentSpec = { ...spec, model: { provider, id } };
  if (provider === '') delete next.model;
  return parseSpec(new TextEncoder().encode(JSON.stringify(next)));
}

/**
 * Swap the model of the active definition: create the next version and deploy it atomically.
 * A risky change (any model change) needs a passed eval for the new version. Otherwise
 * FailedPrecondition eval_required (or eval_failed) is thrown inside the transaction and the new
 * version is rolled back. The new version is created in this call, so RecordEvalResult cannot
 * evaluate it first: a model change is refused with eval_required unless `acknowledge` is set,
 * in which case it deploys as acknowledged_unevaluated. A failed eval always throws eval_failed.
 * Empty provider and model together unpin (remove spec.model); exactly one empty is invalid.
 * The same model (or unpinning an unpinned agent) is a no-op.
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent, new Definition and Deployment (changed=false when nothing changed).
 */
export async function setAgentModelTx(client: pg.PoolClient, req: unknown): Promise<SetModelInit> {
  const { userId, agentId, provider, model, expectedVersion, acknowledge } = parseInput(
    setModelSchema,
    req,
  );
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  const cur = activeRow.spec.model;
  if ((cur?.provider ?? '') === provider && (cur?.id ?? '') === model) {
    return { agent: toAgent(agent), definition: toDefinition(activeRow), changed: false };
  }
  const spec = withModel(activeRow.spec, provider, model);
  const risky = isRisky(activeRow.spec, spec);
  const newRow = await insertNextVersion(client, agentId, userId, spec, risky);
  const status = await evalStatusFor(client, newRow, acknowledge);
  const dep = { agentId, ownerId: agent.owner_id, userId, version: newRow.version };
  const deployment = await activate(client, dep, 'deploy', active, status);
  return {
    agent: toAgent(await loadAgent(client, agentId)),
    definition: toDefinition(newRow),
    deployment,
    changed: true,
  };
}

type ProfileFields = { name?: string; description?: string; instructions?: string };

function profileChanged(spec: AgentSpec, f: ProfileFields): boolean {
  return (
    (f.name !== undefined && f.name !== spec.name) ||
    (f.description !== undefined && f.description !== (spec.description ?? '')) ||
    (f.instructions !== undefined && f.instructions !== spec.instructions)
  );
}

function withProfile(spec: AgentSpec, f: ProfileFields): AgentSpec {
  const next: AgentSpec = { ...spec };
  if (f.name !== undefined) next.name = f.name;
  if (f.instructions !== undefined) next.instructions = f.instructions;
  if (f.description !== undefined) {
    if (f.description === '') delete next.description;
    else next.description = f.description;
  }
  return parseSpec(new TextEncoder().encode(JSON.stringify(next)));
}

/**
 * Replace the name (title), description and/or instructions of the active definition: create the
 * next version and activate it atomically. Model and tools are carried over exactly, so the
 * change is never risky and needs no eval. Fields left unset are unchanged; an empty description
 * removes it. Values equal to the current ones are a no-op (changed=false, nothing written).
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent, new Definition and Deployment (changed=false when nothing changed).
 */
export async function updateAgentProfileTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<UpdateProfileInit> {
  const { userId, agentId, expectedVersion, ...fields } = parseInput(updateProfileSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  if (!profileChanged(activeRow.spec, fields)) {
    return { agent: toAgent(agent), definition: toDefinition(activeRow), changed: false };
  }
  const spec = withProfile(activeRow.spec, fields);
  const newRow = await insertNextVersion(client, agentId, userId, spec, false);
  const dep = { agentId, ownerId: agent.owner_id, userId, version: newRow.version };
  const deployment = await activate(client, dep, 'deploy', active, 'not_required');
  return {
    agent: toAgent(await loadAgent(client, agentId)),
    definition: toDefinition(newRow),
    deployment,
    changed: true,
  };
}

/**
 * Read a definition version (0 = the active version).
 * @param client - scoped client.
 * @param req - request.
 * @returns the Definition.
 */
export async function getDefinitionTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<DefinitionInit> {
  const { agentId, version } = parseInput(getSchema, req);
  const agent = await loadAgent(client, agentId);
  const target = version === 0 ? agent.active_definition_version : version;
  if (target === null) throw notFound('active definition');
  return toDefinition(await findDefinition(client, agentId, target));
}

async function latestDeployment(client: pg.PoolClient, agentId: string): Promise<DeploymentRow> {
  const res = await client.query<DeploymentRow>(
    `SELECT ${DEP_COLUMNS} FROM registry.deployment WHERE agent_id = $1
     ORDER BY deployed_at DESC, id DESC LIMIT 1`,
    [agentId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new ConnectError('nothing_to_roll_back', Code.FailedPrecondition);
  return row;
}

async function evalStatusFor(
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

async function activate(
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
  return toDeployment(res.rows[0] as DeploymentRow);
}

/**
 * Deploy a definition version; risky versions need a passed eval or an acknowledgement,
 * and a failed eval always blocks. Deploying the active version is a no-op.
 * @param client - scoped client.
 * @param req - request.
 * @returns the Deployment.
 */
export async function deployDefinitionTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<DeploymentInit> {
  const { userId, agentId, version, acknowledgeUnevaluated } = parseInput(deploySchema, req);
  const agent = await loadAgent(client, agentId, true);
  const def = await findDefinition(client, agentId, version);
  if (agent.active_definition_version === version) {
    return toDeployment(await latestDeployment(client, agentId));
  }
  const status = await evalStatusFor(client, def, acknowledgeUnevaluated);
  const dep = { agentId, ownerId: agent.owner_id, userId, version };
  return activate(client, dep, 'deploy', agent.active_definition_version, status);
}

/**
 * Roll back to the version that preceded the latest deployment.
 * @param client - scoped client.
 * @param req - request.
 * @returns the rollback Deployment.
 */
export async function rollbackDeploymentTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<DeploymentInit> {
  const { userId, agentId } = parseInput(rollbackSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const latest = await latestDeployment(client, agentId);
  if (latest.previous_version === null) {
    throw new ConnectError('nothing_to_roll_back', Code.FailedPrecondition);
  }
  const dep = { agentId, ownerId: agent.owner_id, userId, version: latest.previous_version };
  return activate(client, dep, 'rollback', agent.active_definition_version, 'not_required');
}

/**
 * Upsert the eval result for a definition version.
 * @param client - scoped client (owner).
 * @param req - request.
 * @returns an empty acknowledgement.
 */
export async function recordEvalResultTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<Record<string, never>> {
  const { userId, agentId, version, passed, reportRef } = parseInput(evalSchema, req);
  await findDefinition(client, agentId, version);
  await client.query(
    `INSERT INTO registry.definition_eval (agent_id, version, owner_id, passed, report_ref)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (agent_id, version)
     DO UPDATE SET passed = EXCLUDED.passed, report_ref = EXCLUDED.report_ref, recorded_at = now()`,
    [agentId, version, userId, passed, reportRef === '' ? null : reportRef],
  );
  return {};
}
