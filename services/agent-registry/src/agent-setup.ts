import type { MessageInitShape } from '@bufbuild/protobuf';
import type { SetAgentSetupResponseSchema } from '@magnet/guard-proto';
import { AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import { Code, ConnectError } from '@connectrpc/connect';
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
import { checkActionTotal, isRisky, parseSpec } from './spec/validate.js';
import type { AgentSetupSpec, AgentSpec } from './spec/validate.js';

type SetSetupInit = MessageInitShape<typeof SetAgentSetupResponseSchema>;

const MAX_TOOLS = 20;
const MAX_ACTIONS_PER_TOOL = AGENT_TOOLS_MAX_ACTIONS;

const actionsSchema = z.array(z.string()).max(MAX_ACTIONS_PER_TOOL);

const setSetupSchema = z.object({
  userId: userIdSchema,
  agentId: ulidSchema,
  tools: z
    .array(z.object({ toolId: z.string(), version: z.number().int(), actions: actionsSchema }))
    .max(MAX_TOOLS),
  setup: z
    .object({
      key: z.string(),
      subAgents: z.boolean(),
      added: z.array(z.object({ toolId: z.string(), actions: actionsSchema })).max(MAX_TOOLS),
    })
    .optional(),
  expectedVersion: z.number().int().min(1),
});

type SetupInput = z.infer<typeof setSetupSchema>['setup'];

function toSetupSpec(setup: SetupInput): AgentSetupSpec | undefined {
  if (setup === undefined) return undefined;
  const added = setup.added.map((a) => ({ tool_id: a.toolId, actions: a.actions }));
  return { key: setup.key, sub_agents: setup.subAgents, added };
}

function nextSpec(
  active: AgentSpec,
  tools: AgentSpec['tools'],
  setup: AgentSetupSpec | undefined,
): AgentSpec {
  const next: AgentSpec = { ...active, tools, setup };
  if (setup === undefined) delete next.setup;
  const spec = parseSpec(new TextEncoder().encode(JSON.stringify(next)));
  checkActionTotal(spec.tools, active.tools);
  return spec;
}

function checkAdded(spec: AgentSpec): void {
  for (const add of spec.setup?.added ?? []) {
    const granted = spec.tools.find((t) => t.tool_id === add.tool_id)?.actions ?? [];
    const missing = add.actions.find((a) => !granted.includes(a));
    if (missing !== undefined) {
      throw new ConnectError(
        `setup.added ${add.tool_id}:${missing} is not in tools`,
        Code.InvalidArgument,
      );
    }
  }
}

export function setupKey(setup: AgentSetupSpec | undefined): string {
  if (setup === undefined) return '';
  const added = setup.added.map((a) => [a.tool_id, a.actions]);
  return JSON.stringify([setup.key, setup.sub_agents, added]);
}

export async function setAgentSetupTx(client: pg.PoolClient, req: unknown): Promise<SetSetupInit> {
  const { userId, agentId, tools, setup, expectedVersion } = parseInput(setSetupSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  const grants = tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const spec = nextSpec(activeRow.spec, grants, toSetupSpec(setup));
  checkAdded(spec);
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
