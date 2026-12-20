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

const NOT_IN_ROOMS = 'spawn_subagent is not available in rooms';

export const SPAWN_DISABLED_TEXT = 'sub-agents are switched off for this agent';

export type Checked =
  { call: SpawnToolInput; parent: Parent; review?: ReviewFacts } | PrepareSubAgentResult;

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

function depthRefusal(deps: SubAgentDeps, parent: Parent): string | undefined {
  const limits = deps.limits ?? SUB_AGENT_DEFAULTS;
  if ((parent.sub?.depth ?? 0) + 1 > limits.maxDepth) {
    return 'sub-agent depth limit reached; do the work yourself instead of spawning';
  }
  return undefined;
}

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

type ParentAgent = { tools?: ToolRef[]; spawnDisabled?: boolean };

type Spawner = { loaded: ParentSkills; grants: Map<string, Set<string>>; inRoom: boolean };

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

function invalidInput(error: ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return INVALID_INPUT;
  const where = issue.path.join('.');
  return `${INVALID_INPUT}: ${where === '' ? '' : `${where}: `}${issue.message}`;
}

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
  const call = withDefaultGrants(request, spawner);
  const plan = await planRefusal(deps, input, call, loaded.parent);
  if (plan !== undefined) return rejected(plan);
  const granted = grantedCall(call, loaded, grants);
  if ('status' in granted) return granted;
  const unmet = skillRequirementRefusal(granted);
  if (unmet !== undefined) return rejected(unmet);
  return { call: granted, parent: loaded.parent };
}
