import { z } from 'zod';
import { ModelTier } from './model-routing.js';

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** One tool a sub-agent was granted. */
export const SubAgentTool = z.object({
  tool_id: z.string(),
  actions: z.array(z.string()),
});
/** Inferred type of {@link SubAgentTool}. */
export type SubAgentTool = z.infer<typeof SubAgentTool>;

/** One skill a sub-agent got at spawn. */
export const SubAgentSkill = z.object({ key: z.string(), name: z.string() });
/** Inferred type of {@link SubAgentSkill}. */
export type SubAgentSkill = z.infer<typeof SubAgentSkill>;

/** Who picked the model a sub-agent ran on: a decision, a rule, or its parent. */
export const SubAgentModelSource = z.enum(['decision', 'rule', 'parent']);
/** Inferred type of {@link SubAgentModelSource}. */
export type SubAgentModelSource = z.infer<typeof SubAgentModelSource>;

/** One sub-agent of a task, running or ended. */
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
  /** Model the sub-agent ran on; all four are null for rows written before model choice. */
  model_provider: z.string().min(1).nullable(),
  model_id: z.string().min(1).nullable(),
  model_tier: ModelTier.nullable(),
  model_source: SubAgentModelSource.nullable(),
  created_at: z.string(),
  ended_at: z.string().nullable(),
});
/** Inferred type of {@link SubAgentView}. */
export type SubAgentView = z.infer<typeof SubAgentView>;

/**
 * `GET /v1/tasks/{id}/sub-agents` response: the task's sub-agents, oldest first. The list is
 * bounded; `truncated` is true when the task has more than were listed (absent otherwise, and
 * from servers that predate the bound).
 */
export const SubAgentsResponse = z.object({
  sub_agents: z.array(SubAgentView),
  truncated: z.boolean().optional(),
});
/** Inferred type of {@link SubAgentsResponse}. */
export type SubAgentsResponse = z.infer<typeof SubAgentsResponse>;

/** The sub-agent an approval came from; absent or null for ordinary approvals. */
export const ApprovalSubAgent = z.object({ id: z.string().regex(ULID), name: z.string() });
/** Inferred type of {@link ApprovalSubAgent}. */
export type ApprovalSubAgent = z.infer<typeof ApprovalSubAgent>;
