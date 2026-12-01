import type { MessageInitShape } from '@bufbuild/protobuf';
import type { SetAgentSetupResponseSchema } from '@magnet/guard-proto';
import {
  AGENT_TOOL_ACTIONS_MAX,
  AGENT_TOOLS_MAX_ACTIONS,
  countAgentToolActions,
} from '@magnet/api-contract';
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
import { isRisky, parseSpec } from './spec/validate.js';
import type { AgentSetupSpec, AgentSpec } from './spec/validate.js';

type SetSetupInit = MessageInitShape<typeof SetAgentSetupResponseSchema>;

const MAX_TOOLS = 20;
const MAX_ACTIONS_PER_TOOL = AGENT_TOOLS_MAX_ACTIONS;

const actionsSchema = z.array(z.string()).max(MAX_ACTIONS_PER_TOOL);

// Key pattern, non-empty actions and duplicate tool_id are enforced by parseSpec on the new spec.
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

/**
 * Refuse an allowlist holding more actions than one agent can hold.
 * @param tools - the whole resulting allowlist.
 * @throws ConnectError InvalidArgument when its action total is over AGENT_TOOL_ACTIONS_MAX.
 */
export function checkActionTotal(tools: AgentSpec['tools']): void {
  const total = countAgentToolActions(tools);
  if (total <= AGENT_TOOL_ACTIONS_MAX) return;
  const limit = `an agent can hold at most ${AGENT_TOOL_ACTIONS_MAX} tool actions`;
  throw new ConnectError(`${limit}; this change would give it ${total}`, Code.InvalidArgument);
}

/** The active spec with tools replaced and setup set (or removed when absent), re-validated. */
function nextSpec(
  active: AgentSpec,
  tools: AgentSpec['tools'],
  setup: AgentSetupSpec | undefined,
): AgentSpec {
  const next: AgentSpec = { ...active, tools, setup };
  if (setup === undefined) delete next.setup;
  const spec = parseSpec(new TextEncoder().encode(JSON.stringify(next)));
  checkActionTotal(spec.tools);
  return spec;
}

/** Throw InvalidArgument for the first added action that the spec's tools do not grant. */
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

/**
 * Key-order independent form of a setup (jsonb reorders object keys).
 * @param setup - the setup, or undefined for none.
 * @returns a string equal for two setups with the same key, sub_agents and added (stored order).
 */
export function setupKey(setup: AgentSetupSpec | undefined): string {
  if (setup === undefined) return '';
  const added = setup.added.map((a) => [a.tool_id, a.actions]);
  return JSON.stringify([setup.key, setup.sub_agents, added]);
}

/**
 * Replace the tool allowlist (spec.tools) and the setup (spec.setup) of the active definition
 * together: create one next version and deploy it with eval status not_required, leaving every
 * other spec field as it was. An unset setup removes spec.setup. The new spec is re-validated; an
 * added action that the new tools do not grant, or tools over AGENT_TOOL_ACTIONS_MAX actions in
 * total, are InvalidArgument. When the set of
 * tool_id@version:action and the setup are both unchanged nothing is written (changed=false); a
 * setup-only change still writes a version.
 * @param client - scoped client.
 * @param req - request.
 * @returns the Agent, new Definition and Deployment (changed=false when nothing changed).
 */
export async function setAgentSetupTx(client: pg.PoolClient, req: unknown): Promise<SetSetupInit> {
  const { userId, agentId, tools, setup, expectedVersion } = parseInput(setSetupSchema, req);
  const agent = await loadAgent(client, agentId, true);
  const active = requireActive(agent.active_definition_version, expectedVersion);
  const activeRow = await findDefinition(client, agentId, active);
  const grants = tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const spec = nextSpec(activeRow.spec, grants, toSetupSpec(setup));
  checkAdded(spec);
  // Only tools and setup differ from the active spec, so isRisky reports a tool set change.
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
