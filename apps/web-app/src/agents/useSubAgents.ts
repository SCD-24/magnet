import type { SubAgentsResponse } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';

/** Loads the sub-agents of a task. */
export type LoadSubAgents = (taskId: string) => Promise<SubAgentsResponse>;

/**
 * What a task's section keeps outside itself: the chat moves the section from the task's working
 * row to its reply, and the list and its open state must survive that move.
 */
export interface SubAgentsMemo {
  data?: SubAgentsResponse;
  open?: boolean;
}

/**
 * Changes arriving within this window after the first one are answered by a single reload at its
 * end. Five seconds: each working sub-agent signals about every 20 s and at each step, so with
 * many of them the signal changes every second, and a shorter window is one request per second
 * per open tab; a status that is five seconds old is still current enough to read.
 */
export const SUB_AGENTS_REFRESH_MS = 5000;

/** The usual time the server takes to cancel what an ended task left running. */
const SETTLE_FIRST_MS = 2000;
/** A second look for a cleanup that ran late. */
const SETTLE_SECOND_MS = 5000;
/** The last look, for a server under load; after it the list is left as it is. */
const SETTLE_LAST_MS = 15000;

/**
 * How long to wait before each further reload of an ended task whose list still shows a running
 * sub-agent. The server writes the task's end first and cancels its running sub-agents shortly
 * after, with no event, so a list loaded in between is stale. The delays grow and then end: the
 * section asks at most this many more times and never polls.
 */
export const SUB_AGENTS_SETTLE_DELAYS_MS: readonly number[] = [
  SETTLE_FIRST_MS,
  SETTLE_SECOND_MS,
  SETTLE_LAST_MS,
];

/** What the section shows. */
export type SubAgentsState =
  { phase: 'loading' } | { phase: 'error' } | { phase: 'ready'; data: SubAgentsResponse };

/** Arguments of useSubAgents. */
export interface UseSubAgentsArgs {
  taskId: string;
  load: LoadSubAgents | undefined;
  /** Changes whenever the task's sub-agents may have changed. */
  signal: number | undefined;
  memo: SubAgentsMemo;
  /** The task is no longer working: its sub-agents are ending without any further signal. */
  ended?: boolean;
}

function initial(memo: SubAgentsMemo): SubAgentsState {
  return memo.data ? { phase: 'ready', data: memo.data } : { phase: 'loading' };
}

/** Loads the list; only the latest request may report, and a failed reload keeps the list shown. */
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

/**
 * Reloads once per window of changes: the first change starts the window, later ones inside it
 * ride along. A steady run of changes therefore still reloads, which a plain debounce would not.
 */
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

/** What useSettleReload watches. */
interface SettleArgs {
  ended: boolean;
  state: SubAgentsState;
  /** Requests answered so far, well or not: each answer may schedule the next reload. */
  loads: number;
  reload: () => void;
}

/**
 * An ended task's sub-agents are cancelled a moment after its end and nothing announces it. So
 * while the list of an ended task still shows one running, it is reloaded after each delay of
 * SUB_AGENTS_SETTLE_DELAYS_MS in turn, and then left as it is.
 */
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

/**
 * The sub-agents of one task: loaded once when shown, and again when `signal` changes. There is
 * no polling; without a signal the list is as loaded, except that an ended task's list is
 * reloaded a bounded number of times while it still shows a sub-agent running.
 * @param args - the task, the loader, the change signal and the memo.
 * @returns the state and a retry for a failed first load.
 */
export function useSubAgents(args: UseSubAgentsArgs) {
  const { state, setState, reload, latest, loads } = useLoader(args);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    reload();
    return () => {
      // A request still in flight belongs to a task or a mount that is gone.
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
