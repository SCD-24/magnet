import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { ToolItem, ToolsApi } from './toolsApi';

/** Shown when the tools cannot be loaded. */
export const LOAD_FAILED = 'Could not load the tools.';

/** Loaded tools and where loading stands. */
export interface ToolsState {
  phase: 'loading' | 'ready' | 'error';
  tools: ToolItem[];
  /** Reloads from scratch, e.g. after an error. */
  retry: () => void;
  /** Sets whether new agents get a tool; the list changes at once and reverts if this rejects. */
  setIncluded: (id: string, next: boolean) => Promise<void>;
  /** Drops the user's choice for a tool; rejects when the reset fails. */
  reset: (id: string) => Promise<void>;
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
type SetTools = (update: (all: ToolItem[]) => ToolItem[]) => void;

/** Replaces the tool with `item`'s id by `item`. */
function replaceTool(all: ToolItem[], item: ToolItem): ToolItem[] {
  return all.map((tool) => (tool.id === item.id ? item : tool));
}

/** Sets the choice of one tool in the list. */
function withChoice(all: ToolItem[], id: string, included: boolean): ToolItem[] {
  return all.map((tool) => (tool.id === id ? { ...tool, includeInNewAgents: included } : tool));
}

/** Toggle and reset, each followed by the matching change to the list. */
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

/**
 * Loads the tools and offers toggle and reset that keep the list in step.
 * @param api - the tool-defaults client.
 * @param onUnauthorized - called when the session has expired.
 * @returns the state and its actions.
 */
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
