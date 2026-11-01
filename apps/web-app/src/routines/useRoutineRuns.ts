import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { ApiError } from '../api';
import type { RoutineRunJson, RoutinesApi } from '../routinesApi';

/** Runs fetched per page. */
export const RUNS_PAGE_SIZE = 20;

/** What useRoutineRuns returns. */
export interface RunsModel {
  phase: 'loading' | 'ready' | 'error';
  runs: RoutineRunJson[];
  nextAfter: string | null;
  loadingMore: boolean;
  more: () => void;
  retry: () => void;
}

type State = Omit<RunsModel, 'more' | 'retry'>;
type SetState = Dispatch<SetStateAction<State>>;
type RunsClient = Pick<RoutinesApi, 'listRoutineRuns'>;

const INITIAL: State = { phase: 'loading', runs: [], nextAfter: null, loadingMore: false };

/** The state while a page loads; a ready list keeps its runs on a reload of page 1. */
function pending(s: State, more: boolean): State {
  return { ...s, phase: more || s.phase === 'ready' ? s.phase : 'loading', loadingMore: more };
}

/** Fetches one page (the first without `after`) and merges it into the state. */
function loadPage(
  api: RunsClient,
  routineId: string,
  after: string | undefined,
  setState: SetState,
  onUnauthorized: () => void,
): void {
  setState((s) => pending(s, Boolean(after)));
  api.listRoutineRuns(routineId, { after, limit: RUNS_PAGE_SIZE }).then(
    (page) =>
      setState((s) => ({
        phase: 'ready',
        loadingMore: false,
        runs: after ? [...s.runs, ...page.runs] : page.runs,
        nextAfter: page.nextAfter,
      })),
    (error: unknown) => {
      if (error instanceof ApiError && error.code === 'unauthorized') onUnauthorized();
      else setState((s) => ({ ...s, phase: 'error', loadingMore: false }));
    },
  );
}

/**
 * Loads the first page of a routine's runs on mount and the following pages on demand.
 * @param api - routines client.
 * @param routineId - routine whose runs are shown.
 * @param onUnauthorized - called when the session ended.
 * @param runsKey - when it changes the first page is fetched again, keeping the shown runs.
 * @returns the runs state and actions.
 */
export function useRoutineRuns(
  api: RunsClient,
  routineId: string,
  onUnauthorized: () => void,
  runsKey = 0,
): RunsModel {
  const [state, setState] = useState<State>(INITIAL);
  const load = useCallback(
    (after?: string) => loadPage(api, routineId, after, setState, onUnauthorized),
    [api, routineId, onUnauthorized],
  );
  // A new runsKey fetches page 1 again; `phase` stays 'ready', so the shown runs stay.
  useEffect(() => load(), [load, runsKey]);
  const resume = state.runs.length > 0 ? (state.nextAfter ?? undefined) : undefined;
  return {
    ...state,
    more: () => state.nextAfter && load(state.nextAfter),
    retry: () => {
      if (!state.loadingMore) load(resume);
    },
  };
}
