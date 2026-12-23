import type {
  BrainLesson,
  BrainLessonGroup,
  BrainLessonList,
  BrainMode,
  BrainStats,
  BrainThreshold,
  BrainThresholdChange,
} from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { isUnauthorized, type Agent } from '../api';
import type { BrainClient } from './brainApi';

export const DEFAULT_MODE: BrainMode = 'off';
export const ACTION_FAILED = 'That did not work. Try again.';

export interface BrainData {
  tools: BrainLessonList;
  programs: BrainLessonList;
  stats: BrainStats;
  defaultMode: BrainMode;
  modes: Record<string, BrainMode>;
  thresholds?: BrainThreshold[];
  thresholdChanges?: BrainThresholdChange[];
}

export const THRESHOLD_CHANGE_LIMIT = 20;

type Phase = 'loading' | 'ready' | 'error';
type Expired = MutableRefObject<() => void>;

export { isUnauthorized };

async function fetchModes(api: BrainClient, ids: string[]): Promise<Record<string, BrainMode>> {
  const entries = await Promise.all(
    ids.map(async (id) => {
      try {
        return [id, (await api.getAgentMode(id)).mode] as const;
      } catch {
        return undefined;
      }
    }),
  );
  return Object.fromEntries(entries.filter((entry) => entry !== undefined));
}

async function optionalRead<T>(read: (() => Promise<T>) | undefined): Promise<T | undefined> {
  try {
    return await read?.();
  } catch {
    return undefined;
  }
}

async function loadThresholds(api: BrainClient): Promise<Partial<BrainData>> {
  const [list, changes] = await Promise.all([
    optionalRead(api.thresholds?.bind(api)),
    optionalRead(api.thresholdChanges?.bind(api, THRESHOLD_CHANGE_LIMIT)),
  ]);
  return { thresholds: list?.thresholds, thresholdChanges: changes?.changes };
}

async function loadData(api: BrainClient, ids: string[]): Promise<BrainData> {
  const [tools, programs, stats, defaultMode, modes, extra] = await Promise.all([
    api.listLessons({ groupBy: 'tool' }),
    api.listLessons({ groupBy: 'program' }),
    api.stats(),
    api.getMode().then(
      (setting) => setting.mode,
      () => DEFAULT_MODE,
    ),
    fetchModes(api, ids),
    loadThresholds(api),
  ]);
  return { tools, programs, stats, defaultMode, modes, ...extra };
}

function useLoader(api: BrainClient, agents: Agent[], expired: Expired) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [data, setData] = useState<BrainData | null>(null);
  const ids = agents.map((agent) => agent.id).join(' ');
  const load = useCallback(
    (quiet = false): Promise<void> => {
      if (!quiet) setPhase('loading');
      const settle = (error: unknown): void => {
        if (isUnauthorized(error)) expired.current();
        else if (!quiet) setPhase('error');
      };
      const show = (next: BrainData): void => {
        setData(next);
        setPhase('ready');
      };
      return loadData(api, ids === '' ? [] : ids.split(' ')).then(show, settle);
    },
    [api, ids, expired],
  );
  useEffect(() => {
    void load();
  }, [load]);
  return { phase, data, load };
}

export function useBrain(api: BrainClient, agents: Agent[], onUnauthorized: () => void) {
  const expired = useRef(onUnauthorized);
  expired.current = onUnauthorized;
  const { phase, data, load } = useLoader(api, agents, expired);
  const run = useCallback(
    async (action: () => Promise<unknown>): Promise<void> => {
      try {
        await action();
      } catch (error) {
        if (isUnauthorized(error)) expired.current();
        throw error;
      }
      await load(true);
    },
    [load],
  );
  return { phase, data, load, run };
}

export type Brain = ReturnType<typeof useBrain>;
export type Confirming =
  | { lesson: BrainLesson }
  | { group: BrainLessonGroup }
  | { bulkDelete: string[]; onCleared?: () => void }
  | 'startOver'
  | null;

function useTitleFocus() {
  const [request, setRequest] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (request > 0) title.current?.focus();
  }, [request]);
  return { title, focusTitle: () => setRequest((count) => count + 1) };
}

export function usePageState() {
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [status, setStatus] = useState('');
  const [failure, setFailure] = useState('');
  const { title, focusTitle } = useTitleFocus();
  const done = (text: string): void => {
    setStatus(text);
    setFailure('');
    setConfirming(null);
    focusTitle();
  };
  const attempt = async (action: () => Promise<void>, text: () => string): Promise<void> => {
    try {
      await action();
      setStatus(text());
      setFailure('');
    } catch {
      setFailure(ACTION_FAILED);
    }
  };
  return { confirming, setConfirming, status, failure, title, done, attempt };
}

export type PageState = ReturnType<typeof usePageState>;

export interface Context {
  api: BrainClient;
  brain: Brain;
  page: PageState;
  onUnauthorized: () => void;
}
