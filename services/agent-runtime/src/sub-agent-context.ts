import {
  SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA,
  SPAWN_SUBAGENT_TOOL_NAME,
  SPAWN_SUBAGENT_TOOL_REF,
} from '@magnet/runtime-contracts';
import type { AgentTool } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { CeilingTool } from './sub-agent.js';
import type { ToolRef } from './tool-describe.js';

const TOOL_DESCRIPTION =
  'Create a sub-agent for one independent part of the current task and wait for its answer: the ' +
  'tool result is its final answer. Use several calls in the same turn for parts that can run ' +
  'side by side; all results arrive before your next turn. Grant only the tools and skills that ' +
  'part needs, chosen from your own.';

/** What a sub-agent turn is bounded by. */
export interface SubAgentTurn {
  depth: number;
  ceiling: CeilingTool[];
  skills: string[];
}

/** The built-in spawn_subagent tool. */
export function spawnTool(): AgentTool {
  return {
    modelName: SPAWN_SUBAGENT_TOOL_NAME,
    toolRef: SPAWN_SUBAGENT_TOOL_REF,
    toolId: 'magnet',
    version: 0,
    action: SPAWN_SUBAGENT_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    inputSchema: SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA,
    destination: '',
    credentialHandle: '',
  };
}

/**
 * The sub-agent row of a task, on the caller's tenant transaction; undefined when the task is
 * not a sub-agent's.
 * @param c - a client inside withUserContext.
 * @param taskId - the task of the turn.
 */
export async function subAgentTurnOf(
  c: pg.PoolClient,
  taskId: string,
): Promise<SubAgentTurn | undefined> {
  const res = await c.query<{ depth: number; tools_ceiling: CeilingTool[]; skills: string[] }>(
    'SELECT depth, tools_ceiling, skills FROM runtime.sub_agent WHERE child_task_id = $1',
    [taskId],
  );
  const row = res.rows[0];
  if (row === undefined) return undefined;
  return { depth: row.depth, ceiling: row.tools_ceiling, skills: row.skills };
}

/** The refs bounded by the ceiling: only ceiling tools the owner currently has, only shared actions. */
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
