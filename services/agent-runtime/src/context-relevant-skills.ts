import { RELEVANT_SKILLS_MAX } from '@magnet/api-contract/retrieval';
import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import type { RunContext } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';

export const SKILL_SEARCH_TIMEOUT_MS = 1500;

export const ONLY_REFS_MAX = 1000;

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

export interface RelevantDeps {
  retrieval?: SkillSearchClient;
  logger?: CapLogger;
}

export interface RelevantRequest {
  skillKeys?: string[];
  query?: string;
  taskId?: string;
  threadId?: string;
  retrievalEnabled?: boolean;
}

type SkillList = NonNullable<RunContext['skills']>;

const BUILTIN_KEYS: ReadonlySet<string> = new Set(BUILTIN_SKILL_KEYS);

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
