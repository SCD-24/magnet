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

/** The spawning parent and the skill keys of its agent. */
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

/** Longest echo of one model-written key in a refusal. */
const MAX_ECHO_CHARS = 80;

/**
 * A model-written key as a refusal may echo it. The refusal is shown to the parent model outside
 * any untrusted envelope, so the key is cut to one bounded line and its markup is escaped: it
 * cannot add lines, tags or a platform note to the result.
 * @param key - the key as the model wrote it.
 * @returns the key as one bounded line with its markup escaped.
 */
export function echoed(key: string): string {
  const line = key.replace(/[\s\p{C}]+/gu, ' ').trim();
  return escapeMarkup([...line].slice(0, MAX_ECHO_CHARS).join(''));
}

/** Why the requested tools or skills exceed the parent's current grants; undefined when within. */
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

/**
 * The spawning parent, read in its own user transaction; no skills are read here.
 * @param deps - the prepare dependencies (the pool).
 * @param input - the prepare input.
 * @returns the parent, or undefined when the task is not the parent agent's.
 */
export function readParent(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
): Promise<Parent | undefined> {
  return withUserContext(deps.pool, input.userId, (c) => loadParent(c, input));
}

/**
 * The skill keys of the parent's agent, read in their own user transaction and bounded by the
 * parent's effective grants: a skill needing a tool action outside them is left out.
 * @param deps - the prepare dependencies (the pool).
 * @param input - the prepare input.
 * @param grants - the parent's effective grants, tool id to actions.
 * @returns the usable skill keys.
 */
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

/**
 * The call with the skills read grant its skills need: a sub-agent reads a skill through the
 * skills tool, so skills granted without that action could never be read. An entry the model
 * already wrote for the tool keeps its other actions and gets the read once.
 */
function withSkillsRead(call: SpawnToolInput): SpawnToolInput {
  const own = call.tools.find((t) => t.tool_id === SKILLS_TOOL_ID);
  if (own?.actions.includes(SKILLS_READ_ACTION) === true) return call;
  const entry = { tool_id: SKILLS_TOOL_ID, actions: [...(own?.actions ?? []), SKILLS_READ_ACTION] };
  return { ...call, tools: [...call.tools.filter((t) => t !== own), entry] };
}

/**
 * The call as it is granted, or why it exceeds the parent's current grants. Granted skills imply
 * the skills read action, added here so the subset check, the Guard and the stored ceiling all
 * see the same grant; a parent that cannot read skills itself cannot grant any.
 * @param call - the spawn call.
 * @param loaded - the parent and the skill keys of its agent.
 * @param grants - the parent's effective grants, computed once by the checks.
 * @returns the granted call, or the refusal.
 */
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
