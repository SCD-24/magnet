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

/** Fetches one page (the first without `after`) and merges it into the state. */
function loadPage(
  api: RunsClient,
  routineId: string,
  after: string | undefined,
  setState: SetState,
  onUnauthorized: () => void,
): void {
  setState((s) => ({ ...s, phase: after ? s.phase : 'loading', loadingMore: Boolean(after) }));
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
 * @returns the runs state and actions.
 */
export function useRoutineRuns(
  api: RunsClient,
  routineId: string,
  onUnauthorized: () => void,
): RunsModel {
  const [state, setState] = useState<State>(INITIAL);
  const load = useCallback(
    (after?: string) => loadPage(api, routineId, after, setState, onUnauthorized),
    [api, routineId, onUnauthorized],
  );
  useEffect(() => load(), [load]);
  const resume = state.runs.length > 0 ? (state.nextAfter ?? undefined) : undefined;
  return {
    ...state,
    more: () => state.nextAfter && load(state.nextAfter),
    retry: () => {
      if (!state.loadingMore) load(resume);
    },
  };
}
