import { BUILTIN_SKILLS, skillRequirementKey } from '@magnet/api-contract/skills';
import { missingRequirements } from '@magnet/db';
import {
  DESKTOP_INPUT_ACTIONS,
  MAX_SUB_AGENT_LIST_ITEMS,
  neverGrantableToSubAgents,
} from '@magnet/runtime-contracts';
import type { SpawnToolGrant, SpawnToolInput, SpawnToolRequest } from '@magnet/runtime-contracts';
import { ROOMS_TOOL_ID } from './context-rooms.js';
import type { ParentSkills } from './sub-agent-grants.js';
import { SKILLS_READ_ACTION, SKILLS_TOOL_ID } from './sub-agent-types.js';

const BUILTIN_TOOL = 'magnet';
const WORK_ITEM_TOOL = 'work_item';
const COMPUTER_TOOL = 'computer';

function defaultAction(toolId: string, action: string): boolean {
  if (neverGrantableToSubAgents(toolId, action)) return false;
  return !(toolId === COMPUTER_TOOL && DESKTOP_INPUT_ACTIONS.includes(action));
}

function defaultTools(grants: Map<string, Set<string>>, inRoom: boolean): SpawnToolGrant[] {
  const tools: SpawnToolGrant[] = [];
  for (const [toolId, held] of grants) {
    if (
      toolId === BUILTIN_TOOL ||
      toolId === WORK_ITEM_TOOL ||
      (inRoom && toolId === ROOMS_TOOL_ID)
    )
      continue;
    const allowed = [...held].filter((a) => defaultAction(toolId, a)).sort();
    const actions = allowed.slice(0, MAX_SUB_AGENT_LIST_ITEMS);
    if (actions.length > 0) tools.push({ tool_id: toolId, actions });
  }
  tools.sort((a, b) => (a.tool_id < b.tool_id ? -1 : a.tool_id > b.tool_id ? 1 : 0));
  return tools.slice(0, MAX_SUB_AGENT_LIST_ITEMS);
}

function supported(key: string, covered: Set<string>): boolean {
  const builtin = BUILTIN_SKILLS.find((s) => s.key === key);
  return builtin === undefined || missingRequirements(builtin.requires, covered).length === 0;
}

function defaultSkills(
  loaded: ParentSkills,
  grants: Map<string, Set<string>>,
  tools: SpawnToolGrant[],
): string[] {
  if (grants.get(SKILLS_TOOL_ID)?.has(SKILLS_READ_ACTION) !== true) return [];
  const { parent, skills } = loaded;
  const covered = new Set(
    [...tools, { tool_id: SKILLS_TOOL_ID, actions: [SKILLS_READ_ACTION] }].flatMap((t) =>
      t.actions.map((a) => skillRequirementKey(t.tool_id, a)),
    ),
  );
  const usable =
    parent.sub === undefined ? skills : new Set(parent.sub.skills.filter((k) => skills.has(k)));
  return [...usable].filter((k) => supported(k, covered)).sort();
}

export function withDefaultGrants(
  request: SpawnToolRequest,
  spawner: { loaded: ParentSkills; grants: Map<string, Set<string>>; inRoom: boolean },
): SpawnToolInput {
  const tools = request.tools ?? defaultTools(spawner.grants, spawner.inRoom);
  const skills = request.skills ?? defaultSkills(spawner.loaded, spawner.grants, tools);
  return { ...request, tools, skills };
}
