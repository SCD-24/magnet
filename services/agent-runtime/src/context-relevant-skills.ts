import { RELEVANT_SKILLS_MAX } from '@magnet/api-contract/retrieval';
import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import type { RunContext } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';

/** Upper bound on the skill search, so a slow memory-engine cannot stall a task's start. */
export const SKILL_SEARCH_TIMEOUT_MS = 1500;

/** The most left-out skill keys one search is limited to. */
export const ONLY_REFS_MAX = 1000;

/** The slice of the memory-engine Retrieval client the skill search needs. */
export interface SkillSearchClient {
  search(
    req: {
      userId: string;
      taskId: string;
      threadId: string;
      query: string;
      sources: string[];
      limit: number;
      onlyRefs: string[];
    },
    options: { timeoutMs: number },
  ): Promise<{ unavailable?: boolean; hits: { ref: string }[] }>;
}

/** What the skill search needs besides the skills. */
export interface RelevantDeps {
  retrieval?: SkillSearchClient;
  logger?: CapLogger;
}

/** What one task's skill search is asked for; all set only for an agent's own turn. */
export interface RelevantRequest {
  /** A sub-agent's snapshot keys; their presence means no search. */
  skillKeys?: string[];
  query?: string;
  taskId?: string;
  threadId?: string;
  /** What the memory answer of this build said; anything but true means no search. */
  retrievalEnabled?: boolean;
}

type SkillList = NonNullable<RunContext['skills']>;

const BUILTIN_KEYS: ReadonlySet<string> = new Set(BUILTIN_SKILL_KEYS);

/**
 * Whether the skills are to be split into a stable list and a searched one: a Retrieval client is
 * wired, the engine said retrieval is on, the turn is an agent's own with a task id and a query,
 * and the agent has more than `cap` custom skills.
 */
export function wantsRelevant(
  deps: RelevantDeps,
  req: RelevantRequest,
  skills: SkillList,
  cap: number,
): boolean {
  if (deps.retrieval === undefined || req.retrievalEnabled !== true) return false;
  if (req.skillKeys !== undefined || !req.query || !req.taskId) return false;
  return skills.filter((s) => !BUILTIN_KEYS.has(s.key)).length > cap;
}

/**
 * The task-independent list (every built-in, then the always-on custom skills up to `cap`) and the
 * custom skills it leaves out, both in list order.
 */
export function splitSkills(
  skills: SkillList,
  alwaysOn: ReadonlySet<string>,
  cap: number,
): { stable: SkillList; leftOut: SkillList } {
  const custom = skills.filter((s) => !BUILTIN_KEYS.has(s.key));
  const kept = custom.filter((s) => alwaysOn.has(s.key)).slice(0, cap);
  const stable = [...skills.filter((s) => BUILTIN_KEYS.has(s.key)), ...kept];
  return { stable, leftOut: custom.filter((s) => !kept.includes(s)) };
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The search of one task over the left-out skills, answered within {@link SKILL_SEARCH_TIMEOUT_MS}. */
function searchLeftOut(
  retrieval: SkillSearchClient,
  userId: string,
  req: RelevantRequest,
  leftOut: SkillList,
) {
  const sent = {
    ...{ userId, taskId: req.taskId ?? '', threadId: req.threadId ?? '' },
    ...{ query: req.query ?? '', sources: ['skills'], limit: RELEVANT_SKILLS_MAX },
    onlyRefs: leftOut.slice(0, ONLY_REFS_MAX).map((s) => s.key),
  };
  return withTimeout(
    retrieval.search(sent, { timeoutMs: SKILL_SEARCH_TIMEOUT_MS }),
    SKILL_SEARCH_TIMEOUT_MS,
  );
}

/**
 * Up to RELEVANT_SKILLS_MAX of the left-out skills, chosen for the task by the skills search. The
 * search is limited to the left-out keys (first {@link ONLY_REFS_MAX} in list order), which this
 * service read itself; the hits only pick among them.
 * @returns the chosen skills in the search's order, or undefined when the search is unavailable,
 *   fails or is too slow (the caller then lists the skills as before).
 */
export async function relevantSkills(
  deps: RelevantDeps,
  ids: { userId: string; agentId: string },
  req: RelevantRequest,
  leftOut: SkillList,
): Promise<SkillList | undefined> {
  if (deps.retrieval === undefined) return undefined;
  try {
    const answer = await searchLeftOut(deps.retrieval, ids.userId, req, leftOut);
    if (answer.unavailable === true) return undefined;
    const byKey = new Map(leftOut.map((s) => [s.key, s]));
    const keys = [...new Set(answer.hits.map((h) => h.ref))].filter((k) => byKey.has(k));
    return keys.slice(0, RELEVANT_SKILLS_MAX).flatMap((k) => byKey.get(k) ?? []);
  } catch (err) {
    deps.logger?.warn(
      { event: 'skills.search_failed', agentId: ids.agentId, error: String(err) },
      'skill search failed; the agent is given the first skills of its list',
    );
    return undefined;
  }
}
