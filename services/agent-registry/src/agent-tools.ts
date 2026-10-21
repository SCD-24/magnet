import type { MessageInitShape } from '@bufbuild/protobuf';
import type { SetAgentToolsResponseSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import { parseInput, ulidSchema, userIdSchema } from './common.js';
import {
  activate,
  evalStatusFor,
  findDefinition,
  insertNextVersion,
  requireActive,
  toDefinition,
} from './definition-store.js';
import { isRisky, parseSpec } from './spec/validate.js';
import type { AgentSpec } from './spec/validate.js';

type SetToolsInit = MessageInitShape<typeof SetAgentToolsResponseSchema>;

const MAX_TOOLS = 20;
const MAX_ACTIONS_PER_TOOL = 20;

// Duplicate tool_id, version >= 1 and non-empty actions are enforced by parseSpec on the new spec.
const setToolsSchema = z.object({
  userId: userIdSchema,
  agentId: ulidSchema,
  tools: z
    .array(
      z.object({
        toolId: z.string(),
        version: z.number().int(),
        actions: z.array(z.string()).max(MAX_ACTIONS_PER_TOOL),
      }),
    )
    .max(MAX_TOOLS),
  expectedVersion: z.number().int().min(1),
  acknowledge: z.boolean().default(false),
});

function withTools(spec: AgentSpec, tools: AgentSpec['tools']): AgentSpec {
  return parseSpec(new TextEncoder().encode(JSON.stringify({ ...spec, tools })));
}

/**
 * Replace the tool allowlist (spec.tools) of the active definition: create the next version and
 * deploy it atomically, leaving every other spec field as it was. The new spec is re-validated
 * (duplicate tool_id, version >= 1 and at least one action per grant are InvalidArgument; at most
 * 20 grants and 20 actions each). Any change to the set of tool_id@version:action is risky: it
 * is refused with FailedPrecondition eval_required unless `acknowledge` is set (then it deploys
 * as acknowledged_unevaluated, exactly like a model change); a failed eval always throws
 * eval_failed. The same set in any order is a no-op (changed=false, nothing written).
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent, new Definition and Deployment (changed=false when nothing changed).
 */
export async function setAgentToolsTx(client: pg.PoolClient, req: unknown): Promise<SetToolsInit> {
  const { userId, agentId, tools, expectedVersion, acknowledge } = parseInput(setToolsSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  const grants = tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const spec = withTools(activeRow.spec, grants);
  // Only tools differ from the active spec, so isRisky is true exactly when the set changed.
  if (!isRisky(activeRow.spec, spec)) {
    return { agent: toAgent(agent), definition: toDefinition(activeRow), changed: false };
  }
  const newRow = await insertNextVersion(client, agentId, userId, spec, true);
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
