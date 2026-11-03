import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { AgentTemplateItem, AgentTemplatesApi, AgentTemplateTexts } from './agentTemplatesApi';

/** Shown when the agent definitions cannot be loaded. */
export const LOAD_FAILED = 'Could not load the agent definitions.';

/** Loaded agent definitions, where loading stands, and the changes that keep the list in step. */
export interface AgentTemplatesState {
  phase: 'loading' | 'ready' | 'error';
  templates: AgentTemplateItem[];
  /** Reloads from scratch, e.g. after an error. */
  retry: () => void;
  /** Saves the texts of the definition with `key`, or adds a new one when `key` is null. */
  save: (key: string | null, texts: AgentTemplateTexts) => Promise<void>;
  /** Resets a built-in definition to its default, or deletes one of the user's own. */
  remove: (key: string) => Promise<void>;
  /** Resets every built-in definition; the user's own stay. */
  resetDefaults: () => Promise<void>;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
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
type SetTemplates = (
  next: AgentTemplateItem[] | ((all: AgentTemplateItem[]) => AgentTemplateItem[]),
) => void;

/** Puts a saved definition in place of the one with its key, or appends a new one. */
function withSaved(all: AgentTemplateItem[], saved: AgentTemplateItem): AgentTemplateItem[] {
  const known = all.some((item) => item.key === saved.key);
  return known ? all.map((item) => (item.key === saved.key ? saved : item)) : [...all, saved];
}

/** Save, remove and reset; remove and reset reload the list, since a reset restores defaults. */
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

/**
 * Loads the user's agent definitions and offers save, remove and reset that keep the list in step.
 * Without a client there are none, and loading is done at once.
 * @param api - the agent definitions client, if the app has one.
 * @param onUnauthorized - called when the session has expired.
 * @returns the state and its actions.
 */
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
