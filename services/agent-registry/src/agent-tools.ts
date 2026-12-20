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

export async function setAgentToolsTx(client: pg.PoolClient, req: unknown): Promise<SetToolsInit> {
  const { userId, agentId, tools, expectedVersion } = parseInput(setToolsSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  const grants = tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const spec = withTools(activeRow.spec, grants);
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
