import { z } from 'zod';
import { ModelTier } from './model-routing.js';

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const SubAgentTool = z.object({
  tool_id: z.string(),
  actions: z.array(z.string()),
});
export type SubAgentTool = z.infer<typeof SubAgentTool>;

export const SubAgentSkill = z.object({ key: z.string(), name: z.string() });
export type SubAgentSkill = z.infer<typeof SubAgentSkill>;

export const SubAgentModelSource = z.enum(['decision', 'rule', 'parent']);
export type SubAgentModelSource = z.infer<typeof SubAgentModelSource>;

export const SubAgentView = z.object({
  id: z.string().regex(ULID),
  name: z.string(),
  status: z.enum(['running', 'completed', 'failed', 'timed_out', 'cancelled']),
  depth: z.number().int().min(1),
  parent_sub_agent_id: z.string().regex(ULID).nullable(),
  tools: z.array(SubAgentTool),
  skills: z.array(SubAgentSkill),
  isolation: z.enum(['none', 'workspace']),
  workspace_path: z.string().nullable(),
  workspace_changed: z.boolean().nullable(),
  model_provider: z.string().min(1).nullable(),
  model_id: z.string().min(1).nullable(),
  model_tier: ModelTier.nullable(),
  model_source: SubAgentModelSource.nullable(),
  created_at: z.string(),
  ended_at: z.string().nullable(),
});
export type SubAgentView = z.infer<typeof SubAgentView>;

export const SubAgentsResponse = z.object({
  sub_agents: z.array(SubAgentView),
  truncated: z.boolean().optional(),
});
export type SubAgentsResponse = z.infer<typeof SubAgentsResponse>;

export const ApprovalSubAgent = z.object({ id: z.string().regex(ULID), name: z.string() });
export type ApprovalSubAgent = z.infer<typeof ApprovalSubAgent>;
