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

/** The built-in tool id (the spawn, delegate and message tools); never granted to a sub-agent. */
const BUILTIN_TOOL = 'magnet';
/**
 * The work-item tool: never in a DEFAULT grant, as deleting a sub-agent purges the items it owns
 * (ADR 0003). It is also never-grantable now, so an explicit request that lists it is refused by
 * the Guard; the skip here keeps the default from naming it at all.
 */
const WORK_ITEM_TOOL = 'work_item';
const COMPUTER_TOOL = 'computer';

/** Whether a default grant may include the action: not never-grantable, not a desktop input. */
function defaultAction(toolId: string, action: string): boolean {
  if (neverGrantableToSubAgents(toolId, action)) return false;
  return !(toolId === COMPUTER_TOOL && DESKTOP_INPUT_ACTIONS.includes(action));
}

/**
 * Every tool action of the parent's grants a default may hold; a tool with none is left out. In a
 * room the whole rooms tool is left out too, as the Guard refuses a room sub-agent that holds it.
 * The list is built after parsing, so it is held to the schema's limits here: the first
 * MAX_SUB_AGENT_LIST_ITEMS tools by tool id, and the first as many actions of each by name.
 */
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

/** Whether every tool action the built-in skill `key` needs is among `covered`; custom skills pass. */
function supported(key: string, covered: Set<string>): boolean {
  const builtin = BUILTIN_SKILLS.find((s) => s.key === key);
  return builtin === undefined || missingRequirements(builtin.requires, covered).length === 0;
}

/**
 * The parent's usable skill keys a sub-agent holding `tools` supports; none when the parent cannot
 * read skills itself, so the default never fails where an explicit list would.
 */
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

/**
 * The request with its omitted lists resolved: omitted tools become every tool action the parent
 * holds that a sub-agent may hold (a sub-agent parent is bounded by its ceiling through `grants`),
 * omitted skills the parent's usable skills those tools support. An explicit list is kept as
 * written; the grant checks still refuse anything outside the parent's grants. In room work the
 * default holds no rooms tool; an explicit rooms entry is kept for the Guard to refuse.
 * @param request - the parsed spawn input.
 * @param spawner - the parent, its usable skill keys, its effective grants and whether it is room work.
 * @returns the call with explicit tools and skills.
 */
export function withDefaultGrants(
  request: SpawnToolRequest,
  spawner: { loaded: ParentSkills; grants: Map<string, Set<string>>; inRoom: boolean },
): SpawnToolInput {
  const tools = request.tools ?? defaultTools(spawner.grants, spawner.inRoom);
  const skills = request.skills ?? defaultSkills(spawner.loaded, spawner.grants, tools);
  return { ...request, tools, skills };
}
