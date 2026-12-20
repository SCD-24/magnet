import type { SubAgentsResponse } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';

export type LoadSubAgents = (taskId: string) => Promise<SubAgentsResponse>;

export interface SubAgentsMemo {
  data?: SubAgentsResponse;
  open?: boolean;
}

export const SUB_AGENTS_REFRESH_MS = 5000;

const SETTLE_FIRST_MS = 2000;
const SETTLE_SECOND_MS = 5000;
const SETTLE_LAST_MS = 15000;

export const SUB_AGENTS_SETTLE_DELAYS_MS: readonly number[] = [
  SETTLE_FIRST_MS,
  SETTLE_SECOND_MS,
  SETTLE_LAST_MS,
];

export type SubAgentsState =
  { phase: 'loading' } | { phase: 'error' } | { phase: 'ready'; data: SubAgentsResponse };

export interface UseSubAgentsArgs {
  taskId: string;
  load: LoadSubAgents | undefined;
  signal: number | undefined;
  memo: SubAgentsMemo;
  ended?: boolean;
}

function initial(memo: SubAgentsMemo): SubAgentsState {
  return memo.data ? { phase: 'ready', data: memo.data } : { phase: 'loading' };
}

function useLoader({ taskId, load, memo }: UseSubAgentsArgs) {
  const [state, setState] = useState<SubAgentsState>(() => initial(memo));
  const [loads, setLoads] = useState(0);
  const latest = useRef(0);
  const reload = useCallback(() => {
    if (!load) return;
    latest.current += 1;
    const mine = latest.current;
    load(taskId)
      .then((data) => {
        if (latest.current !== mine) return;
        memo.data = data;
        setState({ phase: 'ready', data });
        setLoads((n) => n + 1);
      })
      .catch(() => {
        if (latest.current !== mine) return;
        setState((prev) => (prev.phase === 'ready' ? prev : { phase: 'error' }));
        setLoads((n) => n + 1);
      });
  }, [taskId, load, memo]);
  return { state, setState, reload, latest, loads };
}

function useReloadOnSignal(signal: number | undefined, reload: () => void): void {
  const seen = useRef(signal);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const run = useRef(reload);
  useEffect(() => {
    run.current = reload;
  });
  useEffect(() => {
    if (seen.current === signal) return;
    seen.current = signal;
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      run.current();
    }, SUB_AGENTS_REFRESH_MS);
  }, [signal]);
  useEffect(() => () => clearTimeout(timer.current), []);
}

function showsRunning(state: SubAgentsState): boolean {
  return state.phase === 'ready' && state.data.sub_agents.some((s) => s.status === 'running');
}

interface SettleArgs {
  ended: boolean;
  state: SubAgentsState;
  loads: number;
  reload: () => void;
}

function useSettleReload({ ended, state, loads, reload }: SettleArgs): void {
  const tries = useRef(0);
  const stale = ended && loads > 0 && showsRunning(state);
  useEffect(() => {
    const delay = stale ? SUB_AGENTS_SETTLE_DELAYS_MS[tries.current] : undefined;
    if (delay === undefined) return undefined;
    const timer = setTimeout(() => {
      tries.current += 1;
      reload();
    }, delay);
    return () => clearTimeout(timer);
  }, [stale, loads, reload]);
}

export function useSubAgents(args: UseSubAgentsArgs) {
  const { state, setState, reload, latest, loads } = useLoader(args);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    reload();
    return () => {
      latest.current += 1;
    };
  }, [reload, attempt, latest]);
  useReloadOnSignal(args.signal, reload);
  useSettleReload({ ended: args.ended === true, state, loads, reload });
  const retry = useCallback(() => {
    setState({ phase: 'loading' });
    setAttempt((n) => n + 1);
  }, [setState]);
  return { state, retry };
}
