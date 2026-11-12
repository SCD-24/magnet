import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import type { SkillItem, SkillsApi, SkillTexts } from './skillsApi';

/** Shown when the skills cannot be loaded. */
export const LOAD_FAILED = 'Could not load the skills.';
/** Id of the first-party tool that lets an agent load skills. */
export const SKILLS_TOOL_ID = 'skills';

/** Loaded skills, where loading stands, and the changes that keep the list in step. */
export interface SkillsState {
  phase: 'loading' | 'ready' | 'error';
  skills: SkillItem[];
  /** Reloads from scratch, e.g. after an error. */
  retry: () => void;
  /** Saves the texts of the skill with `key`, or adds a new one when `key` is null. */
  save: (key: string | null, texts: SkillTexts) => Promise<void>;
  /** Resets a built-in skill to its default, or deletes one of the user's own. */
  remove: (key: string) => Promise<void>;
  /** Resets every built-in skill; the user's own stay. */
  resetDefaults: () => Promise<void>;
}

/** Runs `run`, reporting an expired session before rethrowing any failure. */
function useGuard(onUnauthorized: () => void) {
  const expired = useRef(onUnauthorized);
  expired.current = onUnauthorized;
  return useCallback(async (run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      if (isUnauthorized(error)) expired.current();
      throw error;
    }
  }, []);
}

type Guard = ReturnType<typeof useGuard>;
type SetSkills = (next: SkillItem[] | ((all: SkillItem[]) => SkillItem[])) => void;

/** Puts a saved skill in place of the one with its key, or appends a new one. */
function withSaved(all: SkillItem[], saved: SkillItem): SkillItem[] {
  const known = all.some((item) => item.key === saved.key);
  return known ? all.map((item) => (item.key === saved.key ? saved : item)) : [...all, saved];
}

/** Save, remove and reset; remove and reset reload the list, since a reset restores defaults. */
function useMutations(api: SkillsApi, guard: Guard, set: SetSkills) {
  const reload = async (): Promise<void> => set(await api.listSkills());
  const save = (key: string | null, texts: SkillTexts): Promise<void> =>
    guard(async () => {
      const saved = await (key === null ? api.createSkill(texts) : api.updateSkill(key, texts));
      set((all) => withSaved(all, saved));
    });
  const remove = (key: string): Promise<void> =>
    guard(async () => {
      await api.deleteSkill(key);
      await reload();
    });
  const resetDefaults = (): Promise<void> =>
    guard(async () => {
      await api.resetDefaults();
      await reload();
    });
  return { save, remove, resetDefaults };
}

/**
 * Loads the user's skills and offers save, remove and reset that keep the list in step.
 * @param api - the skills client.
 * @param onUnauthorized - called when the session has expired.
 * @returns the state and its actions.
 */
export function useSkills(api: SkillsApi, onUnauthorized: () => void): SkillsState {
  const [phase, setPhase] = useState<SkillsState['phase']>('loading');
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const guard = useGuard(onUnauthorized);
  const load = useCallback(() => {
    setPhase('loading');
    guard(async () => setSkills(await api.listSkills())).then(
      () => setPhase('ready'),
      (error: unknown) => !isUnauthorized(error) && setPhase('error'),
    );
  }, [api, guard]);
  useEffect(load, [load]);
  return { phase, skills, retry: load, ...useMutations(api, guard, setSkills) };
}

/** Whether the agent's active definition grants the Skills tool. */
async function hasSkillsTool(api: Pick<Api, 'getAgentTools'>, agentId: string): Promise<boolean> {
  const { tools } = await api.getAgentTools(agentId);
  return tools.some((grant) => grant.tool_id === SKILLS_TOOL_ID);
}

/**
 * Whether no agent in `ids` has the Skills tool, reading one tool list at a time and stopping at
 * the first agent that has it. A failed read rejects, as it did when all were read together.
 */
async function noAgentHasSkillsTool(
  api: Pick<Api, 'getAgentTools'>,
  ids: string[],
  isLive: () => boolean,
): Promise<boolean> {
  for (const id of ids) {
    if (!isLive()) return false;
    if (await hasSkillsTool(api, id)) return false;
  }
  return true;
}

/**
 * Whether none of the agents has the Skills tool, read from each agent's tool list until one has
 * it. False while loading and when any list cannot be read, so the note only shows when it is
 * known to be true.
 * @param api - reads an agent's tools.
 * @param agents - the user's active agents.
 * @returns true when no agent has the Skills tool.
 */
export function useNoSkillsTool(api: Pick<Api, 'getAgentTools'>, agents: Agent[]): boolean {
  const [none, setNone] = useState(false);
  const ids = agents.map((agent) => agent.id).join(' ');
  const reader = useRef(api);
  reader.current = api;
  useEffect(() => {
    let live = true;
    const all = ids === '' ? [] : ids.split(' ');
    noAgentHasSkillsTool(reader.current, all, () => live).then(
      (noTool) => live && setNone(noTool),
      () => live && setNone(false),
    );
    return () => {
      live = false;
    };
  }, [ids]);
  return none;
}
