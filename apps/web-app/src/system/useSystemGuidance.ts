import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { GuidanceItem, SystemApi } from './systemApi';

/** Shown when the sections cannot be loaded. */
export const LOAD_FAILED = 'Could not load the guidance.';

/** Loaded sections and where loading stands. */
export interface GuidanceState {
  phase: 'loading' | 'ready' | 'error';
  sections: GuidanceItem[];
  /** Reloads from scratch, e.g. after an error. */
  retry: () => void;
  /** Saves new text for a section; rejects when the save fails. */
  save: (key: string, text: string) => Promise<void>;
  /** Resets a section to its default; rejects when the reset fails. */
  reset: (key: string) => Promise<void>;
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

/** The section as it is with no user text. */
function withDefault(s: GuidanceItem): GuidanceItem {
  return { ...s, text: s.defaultText, customized: false };
}

/** Replaces the section with `item`'s key by `item`. */
function replaceItem(all: GuidanceItem[], item: GuidanceItem): GuidanceItem[] {
  return all.map((s) => (s.key === item.key ? item : s));
}

type SetSections = (update: (all: GuidanceItem[]) => GuidanceItem[]) => void;

/** Save and reset, each followed by the matching change to the list. */
function useMutations(api: SystemApi, guard: Guard, setSections: SetSections) {
  const save = (key: string, text: string): Promise<void> =>
    guard(async () => {
      const saved = await api.saveGuidance(key, text);
      setSections((all) => replaceItem(all, saved));
    });
  const reset = (key: string): Promise<void> =>
    guard(async () => {
      await api.resetGuidance(key);
      setSections((all) => all.map((s) => (s.key === key ? withDefault(s) : s)));
    });
  return { save, reset };
}

/**
 * Loads the guidance sections and offers save and reset that keep the list in step.
 * @param api - the system-guidance client.
 * @param onUnauthorized - called when the session has expired.
 * @returns the state and its actions.
 */
export function useSystemGuidance(api: SystemApi, onUnauthorized: () => void): GuidanceState {
  const [phase, setPhase] = useState<GuidanceState['phase']>('loading');
  const [sections, setSections] = useState<GuidanceItem[]>([]);
  const guard = useGuard(onUnauthorized);
  const load = useCallback(() => {
    setPhase('loading');
    guard(async () => setSections(await api.listGuidance())).then(
      () => setPhase('ready'),
      (error: unknown) => !isUnauthorized(error) && setPhase('error'),
    );
  }, [api, guard]);
  useEffect(load, [load]);
  const { save, reset } = useMutations(api, guard, setSections);
  return { phase, sections, retry: load, save, reset };
}
