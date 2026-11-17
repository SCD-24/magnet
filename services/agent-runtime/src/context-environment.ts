import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import { SYSTEM_GUIDANCE_SECTIONS } from '@magnet/api-contract/system-guidance';
import { effectiveGuidance, skillInstructions, skillsForAgent, withUserContext } from '@magnet/db';
import { PRELOAD_SKILLS_MAX_CHARS } from '@magnet/runtime-contracts';
import type { RunContext } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { CapLogger } from './agent-message-dropped.js';

/** Upper bound on the settings lookup, so a slow computer-runtime cannot stall a task's start. */
export const COMPUTER_SETTINGS_TIMEOUT_MS = 5000;

/**
 * Upper bound on the custom skills listed in the run context, so a large library cannot bloat the
 * prompt; built-ins are listed beyond it.
 */
const SKILLS_CAP = 100;

/** Tool references of the skills family; one surviving the turn's tool filtering grants the skills. */
const SKILLS_TOOL_PREFIX = 'skills@';

/** Whether a skills tool is among the tools offered this turn. */
export function hasSkillsTool(tools: { toolRef: string }[]): boolean {
  return tools.some((t) => t.toolRef.startsWith(SKILLS_TOOL_PREFIX));
}

/** The slice of the computer-runtime client the run context needs. */
export interface ComputerSettingsClient {
  getComputerSettings(
    req: { userId: string; agentId: string },
    options: { timeoutMs: number },
  ): Promise<{ isolated: boolean; sharedEnabled: boolean; rootEnabled: boolean }>;
  /**
   * The agent's computer control lock (computer.v1.ControlLock value). Optional: the per-turn
   * settings cache does not carry it; the full Computer client does.
   */
  getControl?(
    req: { userId: string; agentId: string },
    options: { timeoutMs: number },
  ): Promise<{ lock: number }>;
}

/**
 * A computer-runtime client that reads each agent's settings once and hands every later caller
 * the same answer or failure (the first caller's timeout applies). Build one per buildContext,
 * so the root gate and the placement share one read; each caller still handles a failure its way.
 * @param client - the computer-runtime client.
 */
export function sharedComputerSettings(client: ComputerSettingsClient): ComputerSettingsClient {
  const reads = new Map<string, ReturnType<ComputerSettingsClient['getComputerSettings']>>();
  return {
    getComputerSettings(ids, options) {
      const key = `${ids.userId}/${ids.agentId}`;
      const found = reads.get(key);
      if (found !== undefined) return found;
      const read = client.getComputerSettings(ids, options);
      reads.set(key, read);
      return read;
    },
  };
}

/** What the environment facts are read from. */
export interface EnvironmentDeps {
  pool: pg.Pool;
  /** computer-runtime client; unset when COMPUTER_URL or the RUNTIME_TLS_* trio is not configured. */
  computerRuntime?: ComputerSettingsClient;
  logger?: CapLogger;
}

/** The environment-derived fields of a run context. */
export type EnvironmentFacts = Pick<RunContext, 'computer' | 'unattended' | 'guidance' | 'skills'>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Where the agent's computer runs now, read fresh so a placement change shows on its next task.
 * 'unknown' when the lookup failed or no computer-runtime client is wired.
 */
async function computerPlacement(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
): Promise<NonNullable<RunContext['computer']>> {
  if (deps.computerRuntime === undefined) return 'unknown';
  try {
    const s = await deps.computerRuntime.getComputerSettings(ids, {
      timeoutMs: COMPUTER_SETTINGS_TIMEOUT_MS,
    });
    return { isolated: s.isolated, sharedEnabled: s.sharedEnabled, rootEnabled: s.rootEnabled };
  } catch (err) {
    deps.logger?.warn(
      { event: 'computer.settings_unreadable', agentId: ids.agentId, error: errorMessage(err) },
      'computer settings unreadable; the agent is told its placement is unknown',
    );
    return 'unknown';
  }
}

/** The built-in guidance texts, used when the user's overrides cannot be read. */
function defaultGuidance(): NonNullable<RunContext['guidance']> {
  return SYSTEM_GUIDANCE_SECTIONS.map((s) => ({ key: s.key, text: s.defaultText }));
}

/**
 * The user's effective system guidance. A failed read is logged and falls back to the defaults,
 * so the task still runs with the built-in guidance.
 */
async function userGuidance(
  deps: EnvironmentDeps,
  userId: string,
): Promise<NonNullable<RunContext['guidance']>> {
  try {
    return await withUserContext(deps.pool, userId, (c) =>
      effectiveGuidance(c, userId, SYSTEM_GUIDANCE_SECTIONS),
    );
  } catch (err) {
    deps.logger?.warn(
      { event: 'guidance.unreadable', error: errorMessage(err) },
      'system guidance unreadable; using the defaults',
    );
    return defaultGuidance();
  }
}

type SkillList = NonNullable<RunContext['skills']>;

const BUILTIN_KEYS: ReadonlySet<string> = new Set(BUILTIN_SKILL_KEYS);

/** Every built-in skill, first, then at most {@link SKILLS_CAP} custom skills. */
function builtinsThenCapped(skills: SkillList): SkillList {
  const builtins = skills.filter((s) => BUILTIN_KEYS.has(s.key));
  const custom = skills.filter((s) => !BUILTIN_KEYS.has(s.key));
  return [...builtins, ...custom.slice(0, SKILLS_CAP)];
}

/**
 * The agent's usable skills: every built-in, then the custom ones capped at {@link SKILLS_CAP}.
 * A skill whose requirements are not all in `granted` is left out. A failed read is
 * logged and leaves the list unset, so the task still runs without it.
 */
async function agentSkills(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
  granted: ReadonlySet<string>,
): Promise<RunContext['skills']> {
  try {
    const skills = await withUserContext(deps.pool, ids.userId, (c) =>
      skillsForAgent(c, ids.userId, ids.agentId, granted),
    );
    return builtinsThenCapped(skills);
  } catch (err) {
    deps.logger?.warn(
      { event: 'skills.unreadable', agentId: ids.agentId, error: errorMessage(err) },
      'agent skills unreadable; the agent is told no skills are listed',
    );
    return undefined;
  }
}

/** The skills limited to a sub-agent's snapshot keys; all of them when it has none. */
function onlyKeys(skills: RunContext['skills'], keys: string[] | undefined) {
  return keys === undefined || skills === undefined
    ? skills
    : skills.filter((s) => keys.includes(s.key));
}

/**
 * The list with each skill's text added in list order while the running total of characters stays
 * within {@link PRELOAD_SKILLS_MAX_CHARS}. The first text that does not fit ends preloading, so the
 * preloaded skills are always a prefix; a null text leaves that skill list-only and goes on.
 */
async function preloadedTexts(
  c: pg.PoolClient,
  ids: { userId: string; agentId: string },
  listed: SkillList,
  granted: ReadonlySet<string>,
): Promise<SkillList> {
  const out = [...listed];
  let total = 0;
  for (const [i, skill] of listed.entries()) {
    const text = await skillInstructions(c, ids.userId, ids.agentId, skill.key, granted);
    if (text === null) continue;
    total += text.length;
    if (total > PRELOAD_SKILLS_MAX_CHARS) break;
    out[i] = { ...skill, instructions: text };
  }
  return out;
}

/**
 * A sub-agent's listed skills with their texts preloaded (the user's own approved text, so no
 * taint). A failed read is logged and returns the plain list: the skills tool still loads them.
 */
async function withInstructions(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
  listed: SkillList,
  granted: ReadonlySet<string>,
): Promise<SkillList> {
  try {
    return await withUserContext(deps.pool, ids.userId, (c) =>
      preloadedTexts(c, ids, listed, granted),
    );
  } catch (err) {
    deps.logger?.warn(
      { event: 'skills.preload_unreadable', agentId: ids.agentId, error: errorMessage(err) },
      'skill texts unreadable; the sub-agent loads its skills with the skills tool',
    );
    return listed;
  }
}

/** What the environment facts of one task are read for. */
interface EnvironmentRequest {
  userId: string;
  agentId: string;
  computerGuidance?: boolean;
  unattended?: boolean;
  skillsGranted?: boolean;
  /** A sub-agent's snapshot: only these skill keys are listed. */
  skillKeys?: string[];
  /** The requirement keys of the tool actions offered; skills needing others are left out. */
  granted?: ReadonlySet<string>;
  /** A sub-agent spawned with preload_skills: the listed skills carry their texts. */
  preloadSkills?: boolean;
}

/**
 * The run-context fields read from the environment at task start.
 * @param deps - pool, optional computer-runtime client and logger.
 * @param req - the task's user and agent; `computerGuidance` when a computer tool is offered
 *   (the only case that reads the placement); `unattended` for a task with no user present;
 *   `skillsGranted` when a skills tool is granted (the only case that reads the skills);
 *   `granted`, the requirement keys of the tool actions offered, to leave out skills needing others
 *   (unset is the empty set);
 *   `preloadSkills` to add the texts of the listed skills (see {@link withInstructions}).
 * @returns fields to spread into the run context; `computer`, `unattended` and `skills` only when
 *   they apply.
 */
export async function environmentFacts(
  deps: EnvironmentDeps,
  req: EnvironmentRequest,
): Promise<EnvironmentFacts> {
  const { userId, agentId } = req;
  const granted = req.granted ?? new Set<string>();
  const [computer, guidance, skills] = await Promise.all([
    req.computerGuidance === true ? computerPlacement(deps, { userId, agentId }) : undefined,
    userGuidance(deps, userId),
    req.skillsGranted === true ? agentSkills(deps, { userId, agentId }, granted) : undefined,
  ]);
  const keyed = onlyKeys(skills, req.skillKeys);
  const listed =
    req.preloadSkills === true && keyed !== undefined && keyed.length > 0
      ? await withInstructions(deps, { userId, agentId }, keyed, granted)
      : keyed;
  return {
    ...(computer === undefined ? {} : { computer }),
    ...(req.unattended === true ? { unattended: true } : {}),
    ...(listed === undefined ? {} : { skills: listed }),
    guidance,
  };
}
