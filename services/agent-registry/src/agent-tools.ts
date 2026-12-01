import type { MessageInitShape } from '@bufbuild/protobuf';
import type { SetAgentToolsResponseSchema } from '@magnet/guard-proto';
import { AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import { setupKey } from './agent-setup.js';
import { parseInput, ulidSchema, userIdSchema } from './common.js';
import {
  activate,
  findDefinition,
  insertNextVersion,
  requireActive,
  toDefinition,
} from './definition-store.js';
import { checkActionTotal, isRisky, parseSpec } from './spec/validate.js';
import type { AgentSetupSpec, AgentSpec } from './spec/validate.js';

type SetToolsInit = MessageInitShape<typeof SetAgentToolsResponseSchema>;

const MAX_TOOLS = 20;
const MAX_ACTIONS_PER_TOOL = AGENT_TOOLS_MAX_ACTIONS;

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

/**
 * The setup with each addition cut to the actions the tools still grant; an addition left with no
 * action is dropped. key and sub_agents are kept as they are.
 * @param setup - the active spec's setup, or undefined for none.
 * @param tools - the new tool allowlist.
 * @returns the reconciled setup, or undefined when there was no setup.
 */
export function reconcileAdded(
  setup: AgentSetupSpec | undefined,
  tools: AgentSpec['tools'],
): AgentSetupSpec | undefined {
  if (setup === undefined) return undefined;
  const added = setup.added
    .map((add) => {
      const granted = tools.find((t) => t.tool_id === add.tool_id)?.actions ?? [];
      return { tool_id: add.tool_id, actions: add.actions.filter((a) => granted.includes(a)) };
    })
    .filter((add) => add.actions.length > 0);
  return { ...setup, added };
}

function withTools(spec: AgentSpec, tools: AgentSpec['tools']): AgentSpec {
  const next = { ...spec, tools, setup: reconcileAdded(spec.setup, tools) };
  const parsed = parseSpec(new TextEncoder().encode(JSON.stringify(next)));
  checkActionTotal(parsed.tools, spec.tools);
  return parsed;
}

/**
 * Replace the tool allowlist (spec.tools) of the active definition: create the next version and
 * deploy it atomically, leaving every other spec field as it was except spec.setup.added, which
 * keeps per tool only the actions the new allowlist still grants (an addition left with no action
 * is dropped). The new spec is re-validated
 * (duplicate tool_id, version >= 1 and at least one action per grant are InvalidArgument; at most
 * 20 grants and 32 actions each, and AGENT_TOOL_ACTIONS_MAX actions in total unless the total
 * does not rise). Any change to the set of tool_id@version:action is risky and deploys with eval status not_required; a change to
 * setup.added alone writes a version that is not risky. The same set in any order with
 * setup.added unchanged is a no-op (changed=false, nothing written).
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent, new Definition and Deployment (changed=false when nothing changed).
 */
export async function setAgentToolsTx(client: pg.PoolClient, req: unknown): Promise<SetToolsInit> {
  const { userId, agentId, tools, expectedVersion } = parseInput(setToolsSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  const grants = tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const spec = withTools(activeRow.spec, grants);
  // Only tools and setup.added differ from the active spec, so isRisky reports a tool set change.
  const toolsChanged = isRisky(activeRow.spec, spec);
  if (!toolsChanged && setupKey(activeRow.spec.setup) === setupKey(spec.setup)) {
    return { agent: toAgent(agent), definition: toDefinition(activeRow), changed: false };
  }
  const newRow = await insertNextVersion(client, agentId, userId, spec, toolsChanged);
  const dep = { agentId, ownerId: agent.owner_id, userId, version: newRow.version };
  const deployment = await activate(client, dep, 'deploy', active, 'not_required');
  return {
    agent: toAgent(await loadAgent(client, agentId)),
    definition: toDefinition(newRow),
    deployment,
    changed: true,
  };
}
