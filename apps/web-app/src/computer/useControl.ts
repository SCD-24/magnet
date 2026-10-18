import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  ComputerControlResponse,
  type ComputerControlAction,
  type ComputerStatus,
} from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import type { StreamFactory } from '../stream';
import {
  CONTROL_ERRORS,
  CONTROL_EVENT,
  INITIAL,
  MESSAGE_MS,
  describeFailure,
  lockOfEvent,
  lockOfResponse,
  lockOfStatus,
  reduce,
  type Action,
  type ControlNotice,
  type Lock,
  type State,
} from './controlState';

export { CONTROL_ERRORS, MESSAGE_MS, type ControlNotice, type Lock };

/** Options of {@link useControl}. */
export interface ControlOptions {
  api: ComputerApi;
  agentId: string;
  /** Last status read; its lock fields feed the merge. */
  status: ComputerStatus | null;
  /** Live stream for `computer.control_changed`; without it only reads and responses update. */
  stream?: StreamFactory | undefined;
  /** Follow the stream only while true: the Computer tab is open. */
  enabled: boolean;
  /**
   * The viewer (tab) whose stream is open, from its ticket: Take over names it so that only this
   * tab's stream forwards input. Undefined while no stream is open.
   */
  viewerId?: (() => string | undefined) | undefined;
  /** Re-reads the status (after a reconnect or a conflict nobody explained). */
  refresh: () => void;
  onUnauthorized?: (() => void) | undefined;
}

/** Result of {@link useControl}. */
export interface ControlState {
  /** The polled status with its state and lock fields overridden by newer control knowledge. */
  status: ComputerStatus | null;
  /** True while this window drives the computer. */
  driving: boolean;
  /** True while the user holds the lock but this window does not drive. */
  heldElsewhere: boolean;
  /** True while the agent has asked for control. */
  requested: boolean;
  /** Epoch ms at which control returns to the agent after the idle warning; 0 for none. */
  warningUntil: number;
  /** A request is in flight. */
  pending: boolean;
  /** Why the last request failed; null when it did not. */
  error: string | null;
  /** The request a retry repeats; null when the error (or no error) has no retry. */
  failed: ComputerControlAction | null;
  /** What to announce about the lock returning; clears itself after a few seconds. */
  notice: ControlNotice | null;
  /** Takes the lock from the agent. Resolves true when the user now holds it. */
  takeOver: () => Promise<boolean>;
  /** Gives the lock back to the agent. Input stops at once. Resolves true when the agent holds it. */
  handBack: () => Promise<boolean>;
  /** Moves control from another tab to this one: hand back, then take over with the new version. */
  controlHere: () => Promise<boolean>;
  /** Hands back on the way out (tab left, panel closed): no state to wait for. */
  release: () => void;
  /** Stops driving locally without telling the server (the live view ended by itself). */
  stopDriving: () => void;
  /** Hides the idle warning after the user acted. */
  dismissWarning: () => void;
  clearError: () => void;
}

function mergeStatus(status: ComputerStatus | null, lock: Lock | null): ComputerStatus | null {
  const running = status?.state === 'agent' || status?.state === 'user';
  if (!status || !lock || !running || lock.version < status.lock_version) return status;
  return {
    ...status,
    state: lock.holder,
    lock_version: lock.version,
    control_requested: lock.requested,
  };
}

/** Feeds status reads and stream events into the reducer. */
function useFeeds(options: ControlOptions, dispatch: Dispatch): void {
  const { agentId, status, stream, enabled, refresh, onUnauthorized } = options;
  const latest = useRef({ refresh, onUnauthorized });
  latest.current = { refresh, onUnauthorized };
  useEffect(() => {
    const action = lockOfStatus(status);
    if (action) dispatch(action);
  }, [status, dispatch]);
  useEffect(() => {
    if (!enabled || !stream) return undefined;
    return stream({
      onEvent: (event) => {
        if (event.type !== CONTROL_EVENT || !('payload' in event)) return;
        for (const action of lockOfEvent(event.payload, agentId)) dispatch(action);
      },
      onAuthError: () => latest.current.onUnauthorized?.(),
      onReconnect: () => latest.current.refresh(),
    });
  }, [stream, enabled, agentId, dispatch]);
}

type Dispatch = (action: Action) => void;

/** What a request reads at call time: the reducer state and the latest options. */
interface Latest {
  state: State;
  options: ControlOptions;
}

function failControl(
  error: unknown,
  action: ComputerControlAction,
  options: ControlOptions,
  dispatch: Dispatch,
): void {
  if (error instanceof ApiError && error.code === 'unauthorized') options.onUnauthorized?.();
  const failure = describeFailure(error, action);
  if (failure.current) dispatch(failure.current);
  if (failure.refresh) options.refresh();
  dispatch({
    type: 'error',
    error: failure.text,
    ...(failure.retry ? { failed: action } : {}),
  });
}

/** Posts one control action; null when it failed (the failure is already reported). */
async function post(
  { options }: Latest,
  dispatch: Dispatch,
  action: ComputerControlAction,
  version: number,
): Promise<ComputerControlResponse | null> {
  dispatch({ type: 'pending', on: true });
  dispatch({ type: 'error', error: null });
  try {
    const viewerId = action === 'take_over' ? options.viewerId?.() : undefined;
    const response = await options.api.setControl(options.agentId, {
      action,
      lock_version: version,
      ...(viewerId === undefined ? {} : { viewer_id: viewerId }),
    });
    dispatch(lockOfResponse(response));
    return response;
  } catch (error) {
    failControl(error, action, options, dispatch);
    return null;
  } finally {
    dispatch({ type: 'pending', on: false });
  }
}

function versionOf({ state, options }: Latest): number {
  return state.lock?.version ?? options.status?.lock_version ?? 0;
}

async function takeOver(latest: Latest, dispatch: Dispatch, version?: number): Promise<boolean> {
  const response = await post(latest, dispatch, 'take_over', version ?? versionOf(latest));
  if (!response) return false;
  dispatch({ type: 'drive', on: response.lock === 'user' });
  return response.lock === 'user';
}

async function handBack(latest: Latest, dispatch: Dispatch): Promise<boolean> {
  // Input stops before the server answers.
  dispatch({ type: 'drive', on: false });
  const response = await post(latest, dispatch, 'hand_back', versionOf(latest));
  if (response?.lock === 'agent')
    dispatch({ type: 'notice', notice: { kind: 'handed_back', idle: false } });
  return response?.lock === 'agent';
}

async function controlHere(latest: Latest, dispatch: Dispatch): Promise<boolean> {
  const response = await post(latest, dispatch, 'hand_back', versionOf(latest));
  if (!response) return false;
  dispatch({ type: 'notice', notice: null });
  return takeOver(latest, dispatch, response.lock_version);
}

async function releaseControl({ state, options }: Latest, dispatch: Dispatch): Promise<void> {
  if (state.lock?.holder !== 'user' || !state.driven) return;
  dispatch({ type: 'drive', on: false });
  try {
    const body = { action: 'hand_back' as const, lock_version: state.lock.version };
    dispatch(lockOfResponse(await options.api.setControl(options.agentId, body)));
  } catch {
    // Best effort: the server returns the lock itself once the viewer is gone.
  }
}

type Runner = (latest: Latest, dispatch: Dispatch) => Promise<boolean>;

/** The request actions, reading the latest state and options when called. */
function useRequests(options: ControlOptions, state: State, dispatch: Dispatch) {
  const latest = useRef<Latest>({ state, options });
  latest.current = { state, options };
  const run = useCallback(
    (action: Runner): Promise<boolean> =>
      latest.current.state.pending ? Promise.resolve(false) : action(latest.current, dispatch),
    [dispatch],
  );
  return {
    takeOver: useCallback(() => run(takeOver), [run]),
    handBack: useCallback(() => run(handBack), [run]),
    controlHere: useCallback(() => run(controlHere), [run]),
    release: useCallback(() => void releaseControl(latest.current, dispatch), [dispatch]),
  };
}

/** Clears the notice and a conflict message after {@link MESSAGE_MS}. */
function useAutoClear({ notice, error }: State, dispatch: Dispatch): void {
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => dispatch({ type: 'notice', notice: null }), MESSAGE_MS);
    return () => clearTimeout(timer);
  }, [notice, dispatch]);
  useEffect(() => {
    if (error !== CONTROL_ERRORS.conflict) return undefined;
    const timer = setTimeout(() => dispatch({ type: 'error', error: null }), MESSAGE_MS);
    return () => clearTimeout(timer);
  }, [error, dispatch]);
}

/**
 * Who holds the computer's input lock and how the user changes it. It merges three sources by
 * lock version (status reads, control responses and `computer.control_changed` stream events of
 * this agent), ignoring anything older than what it knows; the idle warning keeps its hold's
 * version and only sets the countdown. A stream reconnect or resync re-reads the status.
 * @param options - api, agent, status, stream and callbacks.
 * @returns the merged status, the driving flags and the take over / hand back actions.
 */
export function useControl(options: ControlOptions): ControlState {
  const [state, dispatch] = useReducer(reduce, INITIAL);
  useFeeds(options, dispatch);
  useAutoClear(state, dispatch);
  const requests = useRequests(options, state, dispatch);
  return {
    ...requests,
    status: mergeStatus(options.status, state.lock),
    driving: state.driven && state.lock?.holder === 'user',
    heldElsewhere: state.lock?.holder === 'user' && !state.driven,
    requested: state.lock?.holder === 'agent' && state.lock.requested,
    warningUntil: state.warningUntil,
    pending: state.pending,
    error: state.error,
    failed: state.failed,
    notice: state.notice,
    stopDriving: useCallback(() => dispatch({ type: 'drive', on: false }), []),
    dismissWarning: useCallback(() => dispatch({ type: 'dismissWarning' }), []),
    clearError: useCallback(() => dispatch({ type: 'error', error: null }), []),
  };
}
