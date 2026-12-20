import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { isUnauthorized } from '../api';
import type { RoutineRunJson, RoutinesApi } from '../routinesApi';

export const RUNS_PAGE_SIZE = 20;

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

function pending(s: State, more: boolean): State {
  return { ...s, phase: more || s.phase === 'ready' ? s.phase : 'loading', loadingMore: more };
}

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
      if (isUnauthorized(error)) onUnauthorized();
      else setState((s) => ({ ...s, phase: 'error', loadingMore: false }));
    },
  );
}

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
