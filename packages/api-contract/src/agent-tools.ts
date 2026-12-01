import { z } from 'zod';
import { Zod3Int, zod3MaxItems } from './errors.js';

/** Most tools one agent can be granted. */
export const AGENT_TOOLS_MAX_TOOLS = 20;

/** Most actions one grant can list. */
export const AGENT_TOOLS_MAX_ACTIONS = 32;

/**
 * Most tools sent to a model in one call. Equal to OpenAI's documented maximum, the strictest of
 * the providers, so a call within it is accepted by each of them.
 */
export const MODEL_CALL_TOOLS_MAX = 128;

/**
 * Most actions one agent may hold across all its grants, as {@link countAgentToolActions} counts
 * them. Each action is one model tool, and the margin under {@link MODEL_CALL_TOOLS_MAX} is for
 * the up to 3 tools the runtime adds to a turn (send_agent_message, delegate_task,
 * spawn_subagent).
 */
export const AGENT_TOOL_ACTIONS_MAX = 120;

/** Largest `expected_version` a client may send; the version is a Postgres int4. */
export const AGENT_TOOLS_MAX_VERSION = 2_147_483_647;

/** One granted tool version and the actions of it the agent may call. */
export const AgentToolGrant = z.object({
  tool_id: z.string().min(1),
  version: Zod3Int.min(1).max(AGENT_TOOLS_MAX_VERSION),
  actions: z.array(z.string().min(1)).min(1).check(zod3MaxItems(AGENT_TOOLS_MAX_ACTIONS)),
});
/** Inferred type of {@link AgentToolGrant}. */
export type AgentToolGrant = z.infer<typeof AgentToolGrant>;

/**
 * The number of model tools a list of grants asks the tool catalog for: one per distinct action
 * of a tool version, so an action listed twice counts once. An MCP grant counts the same way (an
 * MCP tool is pinned with the single action `call`). The catalog skips actions it does not know,
 * so a turn can be offered fewer tools than this.
 * @param grants - an agent's allowlist, or several grant lists concatenated.
 * @returns the action total.
 */
export function countAgentToolActions(grants: readonly AgentToolGrant[]): number {
  const keys = grants.flatMap((g) => g.actions.map((a) => `${g.tool_id}@${g.version}:${a}`));
  return new Set(keys).size;
}

/**
 * One grant as `GET /v1/agents/{id}/tools` lists it, with the tool's name and description. A
 * grant whose tool is missing or revoked is still listed with `available: false` and empty
 * name and description.
 */
export const AgentToolEntry = AgentToolGrant.extend({
  name: z.string(),
  description: z.string(),
  available: z.boolean().optional(),
});
/** Inferred type of {@link AgentToolEntry}. */
export type AgentToolEntry = z.infer<typeof AgentToolEntry>;

/** `GET /v1/agents/{id}/tools`: the agent's allowlist at its active definition `version`. */
export const GetAgentToolsResponse = z.object({
  version: z.number().int().min(1),
  tools: z.array(AgentToolEntry),
});
/** Inferred type of {@link GetAgentToolsResponse}. */
export type GetAgentToolsResponse = z.infer<typeof GetAgentToolsResponse>;

/**
 * Request body of `PUT /v1/agents/{id}/tools`: the complete new allowlist (empty removes every
 * tool). tool_id must be unique. `acknowledge` accepts that the change is not evaluated.
 */
export const PutAgentToolsRequest = z
  .object({
    tools: z.array(AgentToolGrant).check(zod3MaxItems(AGENT_TOOLS_MAX_TOOLS)),
    expected_version: Zod3Int.min(1).max(AGENT_TOOLS_MAX_VERSION),
    acknowledge: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.tools.forEach((t, i) => {
      if (seen.has(t.tool_id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', i, 'tool_id'],
          message: 'duplicate tool_id',
        });
      }
      seen.add(t.tool_id);
    });
  });
/** Inferred type of {@link PutAgentToolsRequest}. */
export type PutAgentToolsRequest = z.infer<typeof PutAgentToolsRequest>;

/** Agent summary in the PUT response. */
export const PutAgentToolsAgent = z.object({
  id: z.string(),
  handle: z.string(),
  status: z.string(),
  version: z.number().int().min(1).nullable(),
});
/** Inferred type of {@link PutAgentToolsAgent}. */
export type PutAgentToolsAgent = z.infer<typeof PutAgentToolsAgent>;

/** `PUT /v1/agents/{id}/tools` response; `changed` is false when the set was already saved. */
export const PutAgentToolsResponse = z.object({
  agent: PutAgentToolsAgent,
  changed: z.boolean(),
  version: z.number().int().min(1),
});
/** Inferred type of {@link PutAgentToolsResponse}. */
export type PutAgentToolsResponse = z.infer<typeof PutAgentToolsResponse>;

/** Example GET response with one available and one revoked tool. */
export const AGENT_TOOLS_GET_FIXTURE: GetAgentToolsResponse = {
  version: 3,
  tools: [
    {
      tool_id: '01HZX0000000000000000TOOL1',
      version: 2,
      actions: ['read', 'send'],
      name: 'Mailer',
      description: 'Send email',
    },
    {
      tool_id: '01HZX0000000000000000TOOL2',
      version: 1,
      actions: ['run'],
      name: '',
      description: '',
      available: false,
    },
  ],
};

/** Example PUT request. */
export const AGENT_TOOLS_PUT_FIXTURE: PutAgentToolsRequest = {
  tools: [{ tool_id: '01HZX0000000000000000TOOL1', version: 2, actions: ['read'] }],
  expected_version: 3,
  acknowledge: true,
};
