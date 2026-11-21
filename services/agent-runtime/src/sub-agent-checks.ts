import { BUILTIN_SKILLS, skillRequirementKey } from '@magnet/api-contract/skills';
import { missingRequirements, withUserContext } from '@magnet/db';
import { effectiveIsolation, spawnToolInputSchema } from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  SpawnToolInput,
} from '@magnet/runtime-contracts';
import type { ZodError } from 'zod';
import { loadRoom } from './room-routing.js';
import { withDefaultGrants } from './sub-agent-default-grants.js';
import { echoed, grantedCall, parentSkillKeys, readParent } from './sub-agent-grants.js';
import type { ParentSkills } from './sub-agent-grants.js';
import { planTaskRefusal } from './sub-agent-plan-task.js';
import { reviewCall } from './sub-agent-review.js';
import type { ReviewFacts } from './sub-agent-review.js';
import { ISOLATION_UNAVAILABLE, SUB_AGENT_DEFAULTS, rejected } from './sub-agent-types.js';
import type { Parent, ParentSubAgent, SubAgentDeps } from './sub-agent-types.js';
import { workspaceBase } from './sub-agent-workspace-prepare.js';
import type { ToolRef } from './tool-describe.js';

const INVALID_INPUT = 'invalid spawn_subagent input';

/** The refusal of a plan review in a room: a reviewer is never started there. */
const NOT_IN_ROOMS = 'spawn_subagent is not available in rooms';

/** The refusal of every spawn whose parent agent has sub-agents switched off. */
export const SPAWN_DISABLED_TEXT = 'sub-agents are switched off for this agent';

/**
 * The call and the spawning parent, or why the call is refused. A review carries its facts (the
 * review id, the plan id and whether its rows are tainted) on to the insert.
 */
export type Checked =
  { call: SpawnToolInput; parent: Parent; review?: ReviewFacts } | PrepareSubAgentResult;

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

/** The refusal of a spawn past the depth limit; undefined within it. */
function depthRefusal(deps: SubAgentDeps, parent: Parent): string | undefined {
  const limits = deps.limits ?? SUB_AGENT_DEFAULTS;
  if ((parent.sub?.depth ?? 0) + 1 > limits.maxDepth) {
    return 'sub-agent depth limit reached; do the work yourself instead of spawning';
  }
  return undefined;
}

/**
 * Whether the spawn is room work: the parent task was delegated out of a room, or the thread it
 * runs on is a room. Read once here; the room read is skipped for a task delegated out of one.
 */
async function inRoomOf(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  parent: Parent,
): Promise<boolean> {
  if (parent.task.parentInRoom) return true;
  const threadId = input.threadId ?? parent.task.threadId;
  const room = threadId === undefined ? undefined : await loadRoom(deps, input.userId, threadId);
  return room !== undefined;
}

/** The parent agent as the checks read it: its tools and whether it may spawn. */
type ParentAgent = { tools?: ToolRef[]; spawnDisabled?: boolean };

/** The spawning parent, the skill keys of its agent, its effective grants and whether it is room work. */
type Spawner = { loaded: ParentSkills; grants: Map<string, Set<string>>; inRoom: boolean };

/**
 * The parent, its agent read once, its grants and its skill keys, or why the spawn is refused: an
 * unknown task, a depth past the limit, a plan review in a room (an ordinary spawn is allowed
 * there), or an agent with sub-agents switched off. Every refusal is answered
 * before any skill is read; the skills are bounded by the grants, computed once here. A plan review
 * (`input.review`, set by the runtime, never read from the model input) is not turned away by the
 * switch here: reviewChecks lets it through only once reviewCall has accepted it.
 */
async function readSpawner(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
): Promise<Spawner | PrepareSubAgentResult> {
  const parent = await readParent(deps, input);
  if (parent === undefined) return rejected('unknown task');
  const depth = depthRefusal(deps, parent);
  if (depth !== undefined) return rejected(depth);
  const inRoom = await inRoomOf(deps, input, parent);
  if (inRoom && input.review !== undefined) return rejected(NOT_IN_ROOMS);
  const agent: ParentAgent = await deps.agents.getAgent({
    userId: input.userId,
    agentId: input.parentAgentId,
  });
  if (agent.spawnDisabled === true && input.review === undefined) {
    return rejected(SPAWN_DISABLED_TEXT);
  }
  const grants = effectiveGrants(agent.tools ?? [], parent.sub);
  const skills = await parentSkillKeys(deps, input, grants);
  return { loaded: { parent, skills }, grants, inRoom };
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

/**
 * Why the call's plan task is refused, or the plan's branch cannot be the base of its worktree;
 * read in its own user transaction, only when named.
 */
function planRefusal(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  call: SpawnToolInput,
  parent: Parent,
): Promise<string | undefined> {
  if (call.plan_task === undefined) return Promise.resolve(undefined);
  return withUserContext(deps.pool, input.userId, async (c) => {
    const refused = await planTaskRefusal(c, input, call, parent);
    if (refused !== undefined) return refused;
    const base = await workspaceBase(c, call);
    return typeof base === 'string' ? base : undefined;
  });
}

/** The refusal of an input that fails validation, naming the first field and what is wrong. */
function invalidInput(error: ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return INVALID_INPUT;
  const where = issue.path.join('.');
  return `${INVALID_INPUT}: ${where === '' ? '' : `${where}: `}${issue.message}`;
}

/**
 * The checks of a plan review, in a fixed order: the parent and its placement, then the call the
 * runtime builds for the review (the model input is never parsed), then the grant and skill checks
 * of any spawn. The spawn switch does not apply to a review reviewCall accepted; a reviewCall
 * refusal stands, and a review in a room is refused by its placement.
 */
async function reviewChecks(deps: SubAgentDeps, input: PrepareSubAgentInput): Promise<Checked> {
  const spawner = await readSpawner(deps, input);
  if ('status' in spawner) return spawner;
  const { loaded, grants } = spawner;
  const { parent, skills } = loaded;
  const built = await withUserContext(deps.pool, input.userId, (c) =>
    reviewCall(c, deps, input, { parent, skills, grants }),
  );
  if (typeof built === 'string') return rejected(built);
  const granted = grantedCall(built.call, loaded, grants);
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
  const request = parsed.data;
  if (effectiveIsolation(request) === 'workspace' && deps.workspaces === undefined) {
    return rejected(ISOLATION_UNAVAILABLE);
  }
  const spawner = await readSpawner(deps, input);
  if ('status' in spawner) return spawner;
  const { loaded, grants } = spawner;
  // Resolved before the grant checks, so the subset check, the Guard and the stored ceiling all
  // see one explicit list. Pure, so it does not matter that the plan check follows it.
  const call = withDefaultGrants(request, spawner);
  const plan = await planRefusal(deps, input, call, loaded.parent);
  if (plan !== undefined) return rejected(plan);
  const granted = grantedCall(call, loaded, grants);
  if ('status' in granted) return granted;
  const unmet = skillRequirementRefusal(granted);
  if (unmet !== undefined) return rejected(unmet);
  return { call: granted, parent: loaded.parent };
}
