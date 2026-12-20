import {
  SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA,
  SPAWN_SUBAGENT_TOOL_NAME,
  SPAWN_SUBAGENT_TOOL_REF,
  SPAWN_SUBAGENT_WORKSPACE_INPUT_SCHEMA,
} from '@magnet/runtime-contracts';
import type { AgentTool } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { CeilingTool } from './sub-agent.js';
import type { ToolRef } from './tool-describe.js';

const TOOL_DESCRIPTION =
  'Create a sub-agent for one independent part of the current task and wait for its answer: the ' +
  'tool result is its final answer. Use several calls in the same turn for parts that can run ' +
  'side by side; all results arrive before your next turn. Leave out tools and skills to give the ' +
  'sub-agent every tool and skill of yours that a sub-agent may hold; list them only to narrow that.';

const SUB_AGENT_SQL =
  'SELECT depth, tools_ceiling, skills, model_provider, model_id, review_id, preload_skills, ' +
  'workspace_path, workspace_branch FROM runtime.sub_agent WHERE child_task_id = $1';

export interface SubAgentTurn {
  depth: number;
  ceiling: CeilingTool[];
  skills: string[];
  reviewer: boolean;
  model?: { provider: string; id: string };
  preloadSkills?: boolean;
  workspace?: { path: string; branch?: string };
}

export function spawnTool(workspaces = false): AgentTool {
  return {
    modelName: SPAWN_SUBAGENT_TOOL_NAME,
    toolRef: SPAWN_SUBAGENT_TOOL_REF,
    toolId: 'magnet',
    version: 0,
    action: SPAWN_SUBAGENT_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    inputSchema: workspaces
      ? SPAWN_SUBAGENT_WORKSPACE_INPUT_SCHEMA
      : SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA,
    destination: '',
    credentialHandle: '',
  };
}

type SubAgentRow = { depth: number; tools_ceiling: CeilingTool[]; skills: string[] } & {
  model_provider: string | null;
  model_id: string | null;
  review_id?: string | null;
  preload_skills?: boolean;
  workspace_path?: string | null;
  workspace_branch?: string | null;
};

function workspaceOf(row: SubAgentRow): { workspace?: { path: string; branch?: string } } {
  const { workspace_path: path, workspace_branch: branch } = row;
  if (typeof path !== 'string') return {};
  return { workspace: { path, ...(typeof branch === 'string' ? { branch } : {}) } };
}

export async function subAgentTurnOf(
  c: pg.PoolClient,
  taskId: string,
): Promise<SubAgentTurn | undefined> {
  const res = await c.query<SubAgentRow>(SUB_AGENT_SQL, [taskId]);
  const row = res.rows[0];
  if (row === undefined) return undefined;
  const { model_provider: provider, model_id: id } = row;
  const model =
    provider !== null && provider !== '' && id !== null && id !== '' ? { provider, id } : undefined;
  return {
    ...{ depth: row.depth, ceiling: row.tools_ceiling, skills: row.skills },
    reviewer: typeof row.review_id === 'string',
    ...(model === undefined ? {} : { model }),
    ...(row.preload_skills === true ? { preloadSkills: true } : {}),
    ...workspaceOf(row),
  };
}

export function applyCeiling(refs: ToolRef[], ceiling: CeilingTool[]): ToolRef[] {
  const out: ToolRef[] = [];
  for (const ref of refs) {
    const c = ceiling.find((x) => x.tool_id === ref.toolId);
    if (c === undefined) continue;
    const actions = ref.actions.filter((a) => c.actions.includes(a));
    if (actions.length > 0) out.push({ ...ref, actions });
  }
  return out;
}
