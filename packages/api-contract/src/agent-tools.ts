import { z } from 'zod';
import { Zod3Int, zod3MaxItems } from './errors.js';

export const AGENT_TOOLS_MAX_TOOLS = 20;

export const AGENT_TOOLS_MAX_ACTIONS = 32;

export const MODEL_CALL_TOOLS_MAX = 128;

export const AGENT_TOOL_ACTIONS_MAX = 120;

export const AGENT_TOOLS_MAX_VERSION = 2_147_483_647;

export const AgentToolGrant = z.object({
  tool_id: z.string().min(1),
  version: Zod3Int.min(1).max(AGENT_TOOLS_MAX_VERSION),
  actions: z.array(z.string().min(1)).min(1).check(zod3MaxItems(AGENT_TOOLS_MAX_ACTIONS)),
});
export type AgentToolGrant = z.infer<typeof AgentToolGrant>;

export function countAgentToolActions(grants: readonly AgentToolGrant[]): number {
  const keys = grants.flatMap((g) => g.actions.map((a) => `${g.tool_id}@${g.version}:${a}`));
  return new Set(keys).size;
}

export const AgentToolEntry = AgentToolGrant.extend({
  name: z.string(),
  description: z.string(),
  available: z.boolean().optional(),
});
export type AgentToolEntry = z.infer<typeof AgentToolEntry>;

export const GetAgentToolsResponse = z.object({
  version: z.number().int().min(1),
  tools: z.array(AgentToolEntry),
});
export type GetAgentToolsResponse = z.infer<typeof GetAgentToolsResponse>;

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
export type PutAgentToolsRequest = z.infer<typeof PutAgentToolsRequest>;

export const PutAgentToolsAgent = z.object({
  id: z.string(),
  handle: z.string(),
  status: z.string(),
  version: z.number().int().min(1).nullable(),
});
export type PutAgentToolsAgent = z.infer<typeof PutAgentToolsAgent>;

export const PutAgentToolsResponse = z.object({
  agent: PutAgentToolsAgent,
  changed: z.boolean(),
  version: z.number().int().min(1),
});
export type PutAgentToolsResponse = z.infer<typeof PutAgentToolsResponse>;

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

export const AGENT_TOOLS_PUT_FIXTURE: PutAgentToolsRequest = {
  tools: [{ tool_id: '01HZX0000000000000000TOOL1', version: 2, actions: ['read'] }],
  expected_version: 3,
  acknowledge: true,
};
