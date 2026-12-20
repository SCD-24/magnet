import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized } from '../api';
import type { ToolItem, ToolsApi } from './toolsApi';

export const LOAD_FAILED = 'Could not load the tools.';

export interface ToolsState {
  phase: 'loading' | 'ready' | 'error';
  tools: ToolItem[];
  retry: () => void;
  setIncluded: (id: string, next: boolean) => Promise<void>;
  reset: (id: string) => Promise<void>;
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
type SetTools = (update: (all: ToolItem[]) => ToolItem[]) => void;

function replaceTool(all: ToolItem[], item: ToolItem): ToolItem[] {
  return all.map((tool) => (tool.id === item.id ? item : tool));
}

function withChoice(all: ToolItem[], id: string, included: boolean): ToolItem[] {
  return all.map((tool) => (tool.id === id ? { ...tool, includeInNewAgents: included } : tool));
}

function useMutations(api: ToolsApi, guard: Guard, setTools: SetTools) {
  const setIncluded = (id: string, next: boolean): Promise<void> =>
    guard(async () => {
      setTools((all) => withChoice(all, id, next));
      try {
        const saved = await api.setIncluded(id, next);
        setTools((all) => replaceTool(all, saved));
      } catch (error) {
        setTools((all) => withChoice(all, id, !next));
        throw error;
      }
    });
  const reset = (id: string): Promise<void> =>
    guard(async () => {
      await api.resetTool(id);
      setTools((all) =>
        all.map((tool) => (tool.id === id ? { ...tool, includeInNewAgents: tool.default } : tool)),
      );
    });
  return { setIncluded, reset };
}

export function useToolDefaults(api: ToolsApi, onUnauthorized: () => void): ToolsState {
  const [phase, setPhase] = useState<ToolsState['phase']>('loading');
  const [tools, setTools] = useState<ToolItem[]>([]);
  const guard = useGuard(onUnauthorized);
  const load = useCallback(() => {
    setPhase('loading');
    guard(async () => setTools(await api.listTools())).then(
      () => setPhase('ready'),
      (error: unknown) => !isUnauthorized(error) && setPhase('error'),
    );
  }, [api, guard]);
  useEffect(load, [load]);
  const { setIncluded, reset } = useMutations(api, guard, setTools);
  return { phase, tools, retry: load, setIncluded, reset };
}
