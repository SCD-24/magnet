import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized } from '../api';
import type { AgentTemplateItem, AgentTemplatesApi, AgentTemplateTexts } from './agentTemplatesApi';

export const LOAD_FAILED = 'Could not load the agent definitions.';

export interface AgentTemplatesState {
  phase: 'loading' | 'ready' | 'error';
  templates: AgentTemplateItem[];
  retry: () => void;
  save: (key: string | null, texts: AgentTemplateTexts) => Promise<void>;
  remove: (key: string) => Promise<void>;
  resetDefaults: () => Promise<void>;
}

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
type SetTemplates = (
  next: AgentTemplateItem[] | ((all: AgentTemplateItem[]) => AgentTemplateItem[]),
) => void;

function withSaved(all: AgentTemplateItem[], saved: AgentTemplateItem): AgentTemplateItem[] {
  const known = all.some((item) => item.key === saved.key);
  return known ? all.map((item) => (item.key === saved.key ? saved : item)) : [...all, saved];
}

function useMutations(api: AgentTemplatesApi | undefined, guard: Guard, set: SetTemplates) {
  const client = (): AgentTemplatesApi => {
    if (!api) throw new Error('agent definitions are not available');
    return api;
  };
  const reload = async (): Promise<void> => set(await client().listTemplates());
  const save = (key: string | null, texts: AgentTemplateTexts): Promise<void> =>
    guard(async () => {
      const saved = await (key === null
        ? client().createTemplate(texts)
        : client().updateTemplate(key, texts));
      set((all) => withSaved(all, saved));
    });
  const remove = (key: string): Promise<void> =>
    guard(async () => {
      await client().deleteTemplate(key);
      await reload();
    });
  const resetDefaults = (): Promise<void> =>
    guard(async () => {
      await client().resetDefaults();
      await reload();
    });
  return { save, remove, resetDefaults };
}

export function useAgentTemplates(
  api: AgentTemplatesApi | undefined,
  onUnauthorized: () => void,
): AgentTemplatesState {
  const [phase, setPhase] = useState<AgentTemplatesState['phase']>(api ? 'loading' : 'ready');
  const [templates, setTemplates] = useState<AgentTemplateItem[]>([]);
  const guard = useGuard(onUnauthorized);
  const load = useCallback(() => {
    if (!api) return;
    setPhase('loading');
    guard(async () => setTemplates(await api.listTemplates())).then(
      () => setPhase('ready'),
      (error: unknown) => !isUnauthorized(error) && setPhase('error'),
    );
  }, [api, guard]);
  useEffect(load, [load]);
  return { phase, templates, retry: load, ...useMutations(api, guard, setTemplates) };
}
