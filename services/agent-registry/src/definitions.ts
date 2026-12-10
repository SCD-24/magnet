import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type {
  SetAgentModelResponseSchema,
  UpdateAgentProfileResponseSchema,
} from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import type { AgentInit } from './agents.js';
import { notFound, parseInput, ulidSchema, userIdSchema } from './common.js';
import {
  DEP_COLUMNS,
  activate,
  findDefinition,
  insertNextVersion,
  requireActive,
  toDefinition,
  toDeployment,
} from './definition-store.js';
import type { DefinitionInit, DeploymentInit, DeploymentRow } from './definition-store.js';
import { checkActionTotal, isRisky, parseSpec } from './spec/validate.js';
import type { AgentSpec } from './spec/validate.js';

type SetModelInit = MessageInitShape<typeof SetAgentModelResponseSchema>;
type UpdateProfileInit = MessageInitShape<typeof UpdateAgentProfileResponseSchema>;

const MAX_MODEL_LEN = 256;
const MODEL_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'gemini'];
const base = { userId: userIdSchema, agentId: ulidSchema };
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
const setEffortSchema = z.object({
  ...base,
  effort: z.enum(['', 'low', 'medium', 'high'], { error: 'unknown_effort' }),
  expectedVersion: z.number().int().min(1),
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
  checkActionTotal(spec.tools, activeSpec?.tools);
  const risky = isRisky(activeSpec, spec);
  return toDefinition(await insertNextVersion(client, agentId, userId, spec, risky));
}

function withModel(spec: AgentSpec, provider: string, id: string): AgentSpec {
  const next: AgentSpec = { ...spec, model: { provider, id } };
  if (provider === '') delete next.model;
  return parseSpec(new TextEncoder().encode(JSON.stringify(next)));
}

/**
 * Swap the model of the active definition: create the next version and deploy it atomically.
 * A model change is marked risky and deploys with eval status not_required.
 * Empty provider and model together unpin (remove spec.model); exactly one empty is invalid.
 * The same model (or unpinning an unpinned agent) is a no-op.
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent, new Definition and Deployment (changed=false when nothing changed).
 */
export async function setAgentModelTx(client: pg.PoolClient, req: unknown): Promise<SetModelInit> {
  const { userId, agentId, provider, model, expectedVersion } = parseInput(setModelSchema, req);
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
  const dep = { agentId, ownerId: agent.owner_id, userId, version: newRow.version };
  const deployment = await activate(client, dep, 'deploy', active, 'not_required');
  return {
    agent: toAgent(await loadAgent(client, agentId)),
    definition: toDefinition(newRow),
    deployment,
    changed: true,
  };
}

function withEffort(spec: AgentSpec, effort: '' | NonNullable<AgentSpec['effort']>): AgentSpec {
  const next: AgentSpec = { ...spec };
  if (effort === '') delete next.effort;
  else next.effort = effort;
  return parseSpec(new TextEncoder().encode(JSON.stringify(next)));
}

/**
 * Set the reasoning effort of the active definition: create the next version and deploy it
 * atomically, with eval status not_required. An empty effort removes spec.effort. The current
 * value (or clearing an unset one) is a no-op.
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent.
 */
export async function setAgentEffortTx(client: pg.PoolClient, req: unknown): Promise<AgentInit> {
  const { userId, agentId, effort, expectedVersion } = parseInput(setEffortSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const { spec } = await findDefinition(client, agentId, active);
  if ((spec.effort ?? '') === effort) return { ...toAgent(agent), effort };
  const next = withEffort(spec, effort);
  const risky = isRisky(spec, next);
  const { version } = await insertNextVersion(client, agentId, userId, next, risky);
  const dep = { agentId, ownerId: agent.owner_id, userId, version };
  await activate(client, dep, 'deploy', active, 'not_required');
  return toAgent(await loadAgent(client, agentId));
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

/**
 * Deploy a definition version, recorded with eval status not_required. Deploying the active
 * version is a no-op.
 * @param client - scoped client.
 * @param req - request.
 * @returns the Deployment.
 */
export async function deployDefinitionTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<DeploymentInit> {
  const { userId, agentId, version } = parseInput(deploySchema, req);
  const agent = await loadAgent(client, agentId, true);
  await findDefinition(client, agentId, version);
  if (agent.active_definition_version === version) {
    return toDeployment(await latestDeployment(client, agentId));
  }
  const dep = { agentId, ownerId: agent.owner_id, userId, version };
  return activate(client, dep, 'deploy', agent.active_definition_version, 'not_required');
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
