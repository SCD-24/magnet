import { skillRequirementKey } from '@magnet/api-contract/skills';
import { skillsForAgent, withUserContext } from '@magnet/db';
import { escapeMarkup } from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  SpawnToolInput,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { parentInRoomOf } from './room-delegation.js';
import { SKILLS_READ_ACTION, SKILLS_TOOL_ID, rejected } from './sub-agent-types.js';
import type {
  CeilingTool,
  Parent,
  ParentSubAgent,
  ParentTask,
  SubAgentDeps,
} from './sub-agent-types.js';

const SKILLS_NOT_READABLE =
  'you cannot grant skills: reading skills is not one of your own current tools; pass an empty skills list';

const SELECT_PARENT = `SELECT t.hop, t.correlation_id, t.delegation_depth,
    e.payload->>'threadId' AS thread_id
  FROM runtime.task t LEFT JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.id = $1 AND t.owner_agent_id = $2`;

const SELECT_PARENT_SUB_AGENT = `SELECT id, root_task_id, depth, tools_ceiling, skills, plan_id, plan_task_id
  FROM runtime.sub_agent WHERE child_task_id = $1`;

export type ParentSkills = { parent: Parent; skills: Set<string> };

async function loadTask(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
): Promise<ParentTask | undefined> {
  const res = await c.query<{
    hop: number;
    correlation_id: string | null;
    delegation_depth: number;
    thread_id: string | null;
  }>(SELECT_PARENT, [input.taskId, input.parentAgentId]);
  const row = res.rows[0];
  if (row === undefined) return undefined;
  return {
    hop: row.hop,
    correlationId: row.correlation_id,
    threadId: row.thread_id ?? undefined,
    delegationDepth: row.delegation_depth,
    parentInRoom: await parentInRoomOf(c, input.taskId),
  };
}

async function loadSubAgent(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
): Promise<ParentSubAgent | undefined> {
  const subRes = await c.query<{
    id: string;
    root_task_id: string;
    depth: number;
    tools_ceiling: CeilingTool[];
    skills: string[];
    plan_id?: string | null;
    plan_task_id?: string | null;
  }>(SELECT_PARENT_SUB_AGENT, [input.taskId]);
  const s = subRes.rows[0];
  if (s === undefined) return undefined;
  const { id, depth, skills, plan_id: planId, plan_task_id: planTaskId } = s;
  return {
    ...{ id, rootTaskId: s.root_task_id, depth, ceiling: s.tools_ceiling, skills },
    ...(typeof planId === 'string' ? { planId } : {}),
    ...(typeof planTaskId === 'string' ? { planTaskId } : {}),
  };
}

async function loadParent(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
): Promise<Parent | undefined> {
  const task = await loadTask(c, input);
  if (task === undefined) return undefined;
  return { task, sub: await loadSubAgent(c, input) };
}

const MAX_ECHO_CHARS = 80;

export function echoed(key: string): string {
  const line = key.replace(/[\s\p{C}]+/gu, ' ').trim();
  return escapeMarkup([...line].slice(0, MAX_ECHO_CHARS).join(''));
}

function subsetViolation(
  call: SpawnToolInput,
  grants: Map<string, Set<string>>,
  skills: Set<string>,
): string | undefined {
  for (const t of call.tools) {
    const have = grants.get(t.tool_id);
    const missing = t.actions.find((a) => have?.has(a) !== true);
    if (missing !== undefined) {
      return `you cannot grant ${echoed(t.tool_id)}.${echoed(missing)}: it is not one of your own current tools`;
    }
  }
  const unknown = call.skills.find((k) => !skills.has(k));
  if (unknown !== undefined) {
    return `you cannot grant skill ${echoed(unknown)}: it is not one of yours`;
  }
  return undefined;
}

function intersect(a: Set<string>, b: string[]): Set<string> {
  const keep = new Set(b);
  return new Set([...a].filter((k) => keep.has(k)));
}

export function readParent(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
): Promise<Parent | undefined> {
  return withUserContext(deps.pool, input.userId, (c) => loadParent(c, input));
}

export async function parentSkillKeys(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  grants: Map<string, Set<string>>,
): Promise<Set<string>> {
  const granted = new Set(
    [...grants].flatMap(([toolId, actions]) =>
      [...actions].map((a) => skillRequirementKey(toolId, a)),
    ),
  );
  const skills = await withUserContext(deps.pool, input.userId, (c) =>
    skillsForAgent(c, input.userId, input.parentAgentId, granted),
  );
  return new Set(skills.map((s) => s.key));
}

function withSkillsRead(call: SpawnToolInput): SpawnToolInput {
  const own = call.tools.find((t) => t.tool_id === SKILLS_TOOL_ID);
  if (own?.actions.includes(SKILLS_READ_ACTION) === true) return call;
  const entry = { tool_id: SKILLS_TOOL_ID, actions: [...(own?.actions ?? []), SKILLS_READ_ACTION] };
  return { ...call, tools: [...call.tools.filter((t) => t !== own), entry] };
}

export function grantedCall(
  call: SpawnToolInput,
  loaded: ParentSkills,
  grants: Map<string, Set<string>>,
): SpawnToolInput | PrepareSubAgentResult {
  const { parent, skills } = loaded;
  const allowedSkills = parent.sub === undefined ? skills : intersect(skills, parent.sub.skills);
  const reads = grants.get(SKILLS_TOOL_ID)?.has(SKILLS_READ_ACTION) === true;
  const granted = call.skills.length > 0 && reads ? withSkillsRead(call) : call;
  const violation = subsetViolation(granted, grants, allowedSkills);
  if (violation !== undefined) return rejected(violation);
  return call.skills.length > 0 && !reads ? rejected(SKILLS_NOT_READABLE) : granted;
}
