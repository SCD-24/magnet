import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import type { SkillDefaultsApi, SkillItem, SkillsApi, SkillTexts } from './skillsApi';

export const LOAD_FAILED = 'Could not load the skills.';
export const SKILLS_TOOL_ID = 'skills';

export interface SkillsState {
  phase: 'loading' | 'ready' | 'error';
  skills: SkillItem[];
  retry: () => void;
  save: (key: string | null, texts: SkillTexts) => Promise<void>;
  remove: (key: string) => Promise<void>;
  resetDefaults: () => Promise<void>;
  setDefault?: (key: string, enabled: boolean) => Promise<void>;
  clearDefault?: (key: string) => Promise<void>;
}

type SkillsClient = SkillsApi & Partial<SkillDefaultsApi>;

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

function withSaved(all: SkillItem[], saved: SkillItem): SkillItem[] {
  const known = all.some((item) => item.key === saved.key);
  return known ? all.map((item) => (item.key === saved.key ? saved : item)) : [...all, saved];
}

function useMutations(api: SkillsClient, guard: Guard, set: SetSkills) {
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
  return { save, remove, resetDefaults, ...defaultMutations(api, guard, set, reload) };
}

function defaultMutations(
  api: SkillsClient,
  guard: Guard,
  set: SetSkills,
  reload: () => Promise<void>,
) {
  const { setDefault, clearDefault } = api;
  if (!setDefault || !clearDefault) return {};
  return {
    setDefault: (key: string, enabled: boolean): Promise<void> =>
      guard(async () => {
        const saved = await setDefault(key, enabled);
        set((all) => withSaved(all, saved));
      }),
    clearDefault: (key: string): Promise<void> =>
      guard(async () => {
        await clearDefault(key);
        await reload();
      }),
  };
}

export function useSkills(api: SkillsClient, onUnauthorized: () => void): SkillsState {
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

async function hasSkillsTool(api: Pick<Api, 'getAgentTools'>, agentId: string): Promise<boolean> {
  const { tools } = await api.getAgentTools(agentId);
  return tools.some((grant) => grant.tool_id === SKILLS_TOOL_ID);
}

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
