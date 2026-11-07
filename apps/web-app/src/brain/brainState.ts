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
import { ApiError, type Agent } from '../api';
import type { BrainClient } from './brainApi';

/** Brain mode used when none is stored. */
export const DEFAULT_MODE: BrainMode = 'off';
/** Shown when an action on the page fails. */
export const ACTION_FAILED = 'That did not work. Try again.';

/** Everything the page shows, read in one go. */
export interface BrainData {
  /** Lessons grouped by tool. */
  tools: BrainLessonList;
  /** Lessons grouped by program. */
  programs: BrainLessonList;
  stats: BrainStats;
  defaultMode: BrainMode;
  /** Mode of each agent that has one; an agent without one follows the default. */
  modes: Record<string, BrainMode>;
  /** The tunable thresholds; absent when the api has none or they could not be read. */
  thresholds?: BrainThreshold[];
  /** Recent threshold changes; absent when they could not be read. */
  thresholdChanges?: BrainThresholdChange[];
}

/** How many threshold changes the page lists. */
export const THRESHOLD_CHANGE_LIMIT = 20;

type Phase = 'loading' | 'ready' | 'error';
type Expired = MutableRefObject<() => void>;

/**
 * Whether an error is the expired-session failure.
 * @param error - a rejection.
 * @returns true for a 401 from the API.
 */
export const isUnauthorized = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'unauthorized';

/** Reads each agent's mode; an agent whose read fails is left out and follows the default. */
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

/** Runs an optional read; a missing call or a failure leaves the part out instead of failing. */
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

/** Loads the lessons, stats and modes; `run` performs a change and then reloads quietly. */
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

/** The brain state and its change-then-reload action. */
export type Brain = ReturnType<typeof useBrain>;
/** The open confirmation: delete one lesson, delete one group, or start over. */
export type Confirming = { lesson: BrainLesson } | { group: BrainLessonGroup } | 'startOver' | null;

/** Moves focus to the title after a dialog's action, once the dialog has restored focus. */
function useTitleFocus() {
  const [request, setRequest] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (request > 0) title.current?.focus();
  }, [request]);
  return { title, focusTitle: () => setRequest((count) => count + 1) };
}

/** Confirmation, status and failure lines of the page. */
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

/** Status, confirmation and focus state of the page. */
export type PageState = ReturnType<typeof usePageState>;

/** What the page's parts share. */
export interface Context {
  api: BrainClient;
  brain: Brain;
  page: PageState;
  onUnauthorized: () => void;
}
