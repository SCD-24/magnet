import { BUILTIN_SKILLS, skillRequirementKey } from '@magnet/api-contract/skills';
import { missingRequirements, skillsForAgent, withUserContext } from '@magnet/db';
import { escapeMarkup, spawnToolInputSchema } from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  SpawnToolInput,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { ZodError } from 'zod';
import { parentInRoomOf } from './room-delegation.js';
import { loadRoom } from './room-routing.js';
import { planTaskRefusal } from './sub-agent-plan-task.js';
import { reviewCall } from './sub-agent-review.js';
import type { ReviewFacts } from './sub-agent-review.js';
import {
  ISOLATION_UNAVAILABLE,
  SKILLS_READ_ACTION,
  SKILLS_TOOL_ID,
  SUB_AGENT_DEFAULTS,
  rejected,
} from './sub-agent-types.js';
import type {
  CeilingTool,
  Parent,
  ParentSubAgent,
  ParentTask,
  SubAgentDeps,
} from './sub-agent-types.js';
import type { ToolRef } from './tool-describe.js';

const INVALID_INPUT = 'invalid spawn_subagent input';

const NOT_IN_ROOMS = 'spawn_subagent is not available in rooms';

/** The refusal of every spawn whose parent agent has sub-agents switched off. */
export const SPAWN_DISABLED_TEXT = 'sub-agents are switched off for this agent';

const SKILLS_NOT_READABLE =
  'you cannot grant skills: reading skills is not one of your own current tools; pass an empty skills list';

const SELECT_PARENT = `SELECT t.hop, t.correlation_id, t.delegation_depth,
    e.payload->>'threadId' AS thread_id
  FROM runtime.task t LEFT JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.id = $1 AND t.owner_agent_id = $2`;

const SELECT_PARENT_SUB_AGENT = `SELECT id, root_task_id, depth, tools_ceiling, skills, plan_id, plan_task_id
  FROM runtime.sub_agent WHERE child_task_id = $1`;

/**
 * The call and the spawning parent, or why the call is refused. A review carries its facts (the
 * review id, the plan id and whether its rows are tainted) on to the insert.
 */
export type Checked =
  { call: SpawnToolInput; parent: Parent; review?: ReviewFacts } | PrepareSubAgentResult;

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

/** The parent's effective grants: its agent tools, bounded by its own ceiling when a sub-agent. */
function effectiveGrants(
  tools: ToolRef[],
  sub: ParentSubAgent | undefined,
): Map<string, Set<string>> {
  const grants = new Map<string, Set<string>>();
  for (const t of tools) {
    const set = grants.get(t.toolId) ?? new Set<string>();
    for (const a of t.actions) set.add(a);
    grants.set(t.toolId, set);
  }
  if (sub === undefined) return grants;
  const bounded = new Map<string, Set<string>>();
  for (const c of sub.ceiling) {
    const have = grants.get(c.tool_id);
    if (have === undefined) continue;
    bounded.set(c.tool_id, new Set(c.actions.filter((a) => have.has(a))));
  }
  return bounded;
}

/** Longest echo of one model-written key in a refusal. */
const MAX_ECHO_CHARS = 80;

/**
 * A model-written key as a refusal may echo it. The refusal is shown to the parent model outside
 * any untrusted envelope, so the key is cut to one bounded line and its markup is escaped: it
 * cannot add lines, tags or a platform note to the result.
 */
function echoed(key: string): string {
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

/** The parent and the skill keys of its agent, read in one user transaction. */
function readParent(deps: SubAgentDeps, input: PrepareSubAgentInput) {
  return withUserContext(deps.pool, input.userId, async (c) => {
    const parent = await loadParent(c, input);
    if (parent === undefined) return undefined;
    const skills = new Set(
      (await skillsForAgent(c, input.userId, input.parentAgentId)).map((s) => s.key),
    );
    return { parent, skills };
  });
}

/**
 * Why a spawn is refused by where it happens: past the depth limit, in a room, or in a task
 * delegated out of a room (which may not delegate again either).
 */
async function placementRefusal(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  parent: Parent,
): Promise<string | undefined> {
  const limits = deps.limits ?? SUB_AGENT_DEFAULTS;
  if ((parent.sub?.depth ?? 0) + 1 > limits.maxDepth) {
    return 'sub-agent depth limit reached; do the work yourself instead of spawning';
  }
  if (parent.task.parentInRoom) return NOT_IN_ROOMS;
  const threadId = input.threadId ?? parent.task.threadId;
  const room = threadId === undefined ? undefined : await loadRoom(deps, input.userId, threadId);
  return room === undefined ? undefined : NOT_IN_ROOMS;
}

/** The parent agent as the checks read it: its tools and whether it may spawn. */
type ParentAgent = { tools?: ToolRef[]; spawnDisabled?: boolean };

/** The spawning parent, the skill keys of its agent, and the agent itself. */
type Spawner = { parent: Parent; skills: Set<string>; agent: ParentAgent };

/**
 * The parent and its agent, read once, or why the spawn is refused: an unknown task, its
 * placement, or an agent with sub-agents switched off.
 */
async function readSpawner(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
): Promise<Spawner | PrepareSubAgentResult> {
  const loaded = await readParent(deps, input);
  if (loaded === undefined) return rejected('unknown task');
  const placement = await placementRefusal(deps, input, loaded.parent);
  if (placement !== undefined) return rejected(placement);
  const agent: ParentAgent = await deps.agents.getAgent({
    userId: input.userId,
    agentId: input.parentAgentId,
  });
  if (agent.spawnDisabled === true) return rejected(SPAWN_DISABLED_TEXT);
  return { ...loaded, agent };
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
 */
function grantedCall(
  call: SpawnToolInput,
  loaded: Spawner,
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

/**
 * Why a granted built-in skill needs tool actions the granted call does not hold; undefined when
 * every granted skill is covered. Custom skills have no requirements.
 */
function skillRequirementRefusal(call: SpawnToolInput): string | undefined {
  const childGranted = new Set(
    call.tools.flatMap((t) => t.actions.map((a) => skillRequirementKey(t.tool_id, a))),
  );
  for (const key of call.skills) {
    const builtin = BUILTIN_SKILLS.find((s) => s.key === key);
    if (builtin === undefined) continue;
    const missing = missingRequirements(builtin.requires, childGranted);
    if (missing.length > 0) {
      const names = missing.map(echoed).join(', ');
      return `you cannot grant skill ${echoed(key)}: it needs tool actions the sub-agent is not granted: ${names}`;
    }
  }
  return undefined;
}

/** Why the call's plan task is refused; read in its own user transaction, only when named. */
function planRefusal(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  call: SpawnToolInput,
  parent: Parent,
): Promise<string | undefined> {
  if (call.plan_task === undefined) return Promise.resolve(undefined);
  return withUserContext(deps.pool, input.userId, (c) => planTaskRefusal(c, input, call, parent));
}

/** The refusal of an input that fails validation, naming the first field and what is wrong. */
function invalidInput(error: ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return INVALID_INPUT;
  const where = issue.path.join('.');
  return `${INVALID_INPUT}: ${where === '' ? '' : `${where}: `}${issue.message}`;
}

/** The parent's grants, computed once from the agent that was read once. */
const grantsOf = (spawner: Spawner): Map<string, Set<string>> =>
  effectiveGrants(spawner.agent.tools ?? [], spawner.parent.sub);

/**
 * The checks of a plan review, in a fixed order: the parent, its placement and the spawn switch,
 * then the call the runtime builds for the review (the model input is never parsed), then the
 * grant and skill checks of any spawn.
 */
async function reviewChecks(deps: SubAgentDeps, input: PrepareSubAgentInput): Promise<Checked> {
  const spawner = await readSpawner(deps, input);
  if ('status' in spawner) return spawner;
  const { parent, skills } = spawner;
  const grants = grantsOf(spawner);
  const built = await withUserContext(deps.pool, input.userId, (c) =>
    reviewCall(c, deps, input, { parent, skills, grants }),
  );
  if (typeof built === 'string') return rejected(built);
  const granted = grantedCall(built.call, spawner, grants);
  if ('status' in granted) return granted;
  const unmet = skillRequirementRefusal(granted);
  if (unmet !== undefined) return rejected(unmet);
  return { call: granted, parent, review: built.review };
}

/**
 * Every check before the Guard: the parsed call and the parent, or why it is refused. A plan
 * review (`input.review`) takes its own path, see reviewChecks.
 */
export async function checks(deps: SubAgentDeps, input: PrepareSubAgentInput): Promise<Checked> {
  if (input.review !== undefined) return reviewChecks(deps, input);
  const parsed = spawnToolInputSchema.safeParse(input.input);
  if (!parsed.success) return rejected(invalidInput(parsed.error));
  const call = parsed.data;
  if (call.isolation !== undefined && deps.workspaces === undefined) {
    return rejected(ISOLATION_UNAVAILABLE);
  }
  const spawner = await readSpawner(deps, input);
  if ('status' in spawner) return spawner;
  const plan = await planRefusal(deps, input, call, spawner.parent);
  if (plan !== undefined) return rejected(plan);
  const granted = grantedCall(call, spawner, grantsOf(spawner));
  if ('status' in granted) return granted;
  const unmet = skillRequirementRefusal(granted);
  if (unmet !== undefined) return rejected(unmet);
  return { call: granted, parent: spawner.parent };
}
