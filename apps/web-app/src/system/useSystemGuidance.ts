import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized } from '../api';
import type { GuidanceItem, SystemApi } from './systemApi';

export const LOAD_FAILED = 'Could not load the guidance.';

export interface GuidanceState {
  phase: 'loading' | 'ready' | 'error';
  sections: GuidanceItem[];
  retry: () => void;
  save: (key: string, text: string) => Promise<void>;
  reset: (key: string) => Promise<void>;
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

function withDefault(s: GuidanceItem): GuidanceItem {
  return { ...s, text: s.defaultText, customized: false };
}

function replaceItem(all: GuidanceItem[], item: GuidanceItem): GuidanceItem[] {
  return all.map((s) => (s.key === item.key ? item : s));
}

type SetSections = (update: (all: GuidanceItem[]) => GuidanceItem[]) => void;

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
