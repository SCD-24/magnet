import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { SetDelegationTargetsResponseSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import { parseInput, ulidSchema, userIdSchema } from './common.js';
import {
  activate,
  findDefinition,
  insertNextVersion,
  requireActive,
  toDefinition,
} from './definition-store.js';
import { parseSpec } from './spec/validate.js';
import type { AgentSpec } from './spec/validate.js';

type DelegationTargetsInit = MessageInitShape<typeof SetDelegationTargetsResponseSchema>;

const MAX_DELEGATION_TARGETS = 8;
const requestSchema = z.object({
  userId: userIdSchema,
  agentId: ulidSchema,
  expectedVersion: z.number().int().min(1),
  canDelegateTo: z.array(ulidSchema).max(MAX_DELEGATION_TARGETS),
});

function invalid(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

/** Throw InvalidArgument unless the ids are unique, not the agent itself and active agents of the user. */
async function requireTargets(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  targets: string[],
): Promise<void> {
  if (new Set(targets).size !== targets.length) throw invalid('delegation_target_duplicate');
  if (targets.includes(agentId)) throw invalid('delegation_target_self');
  if (targets.length === 0) return;
  const res = await client.query<{ id: string }>(
    `SELECT id FROM registry.agent WHERE id = ANY($1::text[]) AND owner_id = $2 AND status = 'active'`,
    [targets, userId],
  );
  if (res.rows.length !== targets.length) throw invalid('delegation_target_unknown');
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

function withTargets(spec: AgentSpec, targets: string[]): AgentSpec {
  const next: AgentSpec = { ...spec };
  if (targets.length === 0) delete next.collaboration;
  else next.collaboration = { ...spec.collaboration, can_delegate_to: targets };
  return parseSpec(new TextEncoder().encode(JSON.stringify(next)));
}

/**
 * Replace collaboration.can_delegate_to of the active definition: create the next version and
 * activate it atomically. Model and tools carry over, so the change is never risky. Ids must be
 * unique, other than the agent itself and active agents of the same user. An unchanged set is a
 * no-op (changed=false, nothing written).
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent, new Definition and Deployment (changed=false when nothing changed).
 */
export async function setDelegationTargetsTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<DelegationTargetsInit> {
  const { userId, agentId, expectedVersion, canDelegateTo } = parseInput(requestSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  await requireTargets(client, userId, agentId, canDelegateTo);
  if (sameSet(activeRow.spec.collaboration?.can_delegate_to ?? [], canDelegateTo)) {
    return { agent: toAgent(agent), definition: toDefinition(activeRow), changed: false };
  }
  const spec = withTargets(activeRow.spec, canDelegateTo);
  const newRow = await insertNextVersion(client, agentId, userId, spec, false);
  const dep = { agentId, ownerId: agent.owner_id, userId, version: newRow.version };
  const deployment = await activate(client, dep, 'deploy', active, 'not_required');
  const updated = toAgent(await loadAgent(client, agentId));
  return { agent: updated, definition: toDefinition(newRow), deployment, changed: true };
}
