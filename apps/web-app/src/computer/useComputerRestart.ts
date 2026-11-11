import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerViewState } from '@magnet/api-contract';
import type { ComputerApi, SharedComputerApi } from '../computerApi';

const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;

/** Plain words for each reason the server refuses a restart with (HTTP 409). */
export const RESTART_REFUSAL_TEXT: Record<string, string> = {
  restart_input_held:
    'Someone holds the computer or a handoff is pending. Finish or hand back control, then try again.',
  restart_tasks_unfinished:
    'An agent on this computer still has unfinished work. Try again when it is done.',
  restart_programs_running:
    'Background programs started since you looked. Tick the box to stop them, then restart.',
  restart_in_progress: 'The computer is already restarting. Wait until it is back.',
  restart_conflict: 'The computer changed while checking. Try again.',
};
const RESTARTED_TEXT = 'Restarting the computer.';
const RESTARTED_SIZE_TEXT = `${RESTARTED_TEXT} The new size applies when it is back.`;
const NOT_RUNNING_TEXT = 'The computer is not running, so there is nothing to restart.';
const FAILED_TEXT = "Couldn't restart the computer. Try again.";

/** Result of {@link useComputerRestart}. */
export interface RestartControl {
  /** True while the restart request is in flight. */
  restarting: boolean;
  /** What the last restart did, in plain words; empty before the first one or after a clear. */
  message: string;
  /**
   * Asks the server to restart; `confirmStopPrograms` is the user's tick in the box. `isolated`
   * says the computer is the agent's own, the only kind that has a size to apply.
   * `resetSystemDisk` boots onto a fresh system disk instead of just restarting.
   */
  restart: (confirmStopPrograms: boolean, isolated?: boolean, resetSystemDisk?: boolean) => void;
  /** Forgets the message. */
  clear: () => void;
}

/** Which computer to restart: one agent's (`api` and `agentId`) or the shared one (no `agentId`). */
export type RestartTarget =
  { api: ComputerApi; agentId: string } | { api: SharedComputerApi; agentId?: undefined };

/** Options of {@link useComputerRestart}. */
export type ComputerRestartOptions = RestartTarget & {
  /** Called after every attempt that reached the server, to read the settings again. */
  onSettled: () => void;
  /**
   * Called once the server accepted a restart: the computer is now starting. Gets a callback to
   * run when the computer is back, which forgets the restart message.
   */
  onRestarted?: ((onBack: () => void) => void) | undefined;
  onUnauthorized?: (() => void) | undefined;
};

function messageFor(error: unknown): string {
  if (error instanceof ApiError && error.status === HTTP_CONFLICT) {
    return RESTART_REFUSAL_TEXT[error.reason] ?? FAILED_TEXT;
  }
  if (error instanceof ApiError && error.status === HTTP_NOT_FOUND) return NOT_RUNNING_TEXT;
  return FAILED_TEXT;
}

/** Sends the restart to the shared computer or to the agent's, as `options` say. */
function send(options: RestartTarget, confirmStopPrograms: boolean, reset: boolean) {
  const body = {
    confirm_stop_programs: confirmStopPrograms,
    ...(reset ? { reset_system_disk: true } : {}),
  };
  return options.agentId === undefined
    ? options.api.restartComputer(body)
    : options.api.restartComputer(options.agentId, body);
}

/** Asks for the restart and answers what to tell the user, whatever happened. */
function attempt(
  options: ComputerRestartOptions,
  confirmStopPrograms: boolean,
  isolated: boolean,
  reset: boolean,
  forget: () => void,
): Promise<string> {
  return send(options, confirmStopPrograms, reset)
    .then(() => {
      options.onRestarted?.(forget);
      return isolated ? RESTARTED_SIZE_TEXT : RESTARTED_TEXT;
    })
    .catch((error: unknown) => {
      if (isUnauthorized(error)) options.onUnauthorized?.();
      return messageFor(error);
    });
}

/** A ref that is false once the component unmounted. */
function useMounted(): { current: boolean } {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/**
 * Restarts one agent's computer so a stored size applies, or the shared computer (give the shared
 * api and no `agentId`), and keeps what happened as a message. Only the signed-in owner's session
 * can call it; there is no agent-side path.
 * @param options - api, agent (none for the shared computer), the settings reload and the sign-out callback.
 * @returns the restart state and actions.
 */
export function useComputerRestart(options: ComputerRestartOptions): RestartControl {
  const [state, setState] = useState({ restarting: false, message: '' });
  const latest = useRef(options);
  latest.current = options;
  const mounted = useMounted();
  const clear = useCallback(() => setState((s) => (s.message ? { ...s, message: '' } : s)), []);
  const restart = useCallback(
    (confirmStopPrograms: boolean, isolated = false, resetSystemDisk = false) => {
      setState({ restarting: true, message: '' });
      const { current } = latest;
      void attempt(current, confirmStopPrograms, isolated, resetSystemDisk, clear).then(
        (message) => {
          latest.current.onSettled();
          if (mounted.current) setState({ restarting: false, message });
        },
      );
    },
    [clear],
  );
  return { ...state, restart, clear };
}

/**
 * Reads the settings again when a restart this component started ends, that is when the computer
 * leaves waking for a known state, so the restart shows the size it came back with. An ordinary
 * wake does not read. The state comes from the Computer tab's status poll. The same moment runs the
 * callback the restart handed over, so its message does not outlive the restart.
 * @param state - the computer's state when known.
 * @param refresh - the silent settings read.
 * @param onRestarted - the caller's callback for an accepted restart.
 * @returns the `onRestarted` callback to give {@link useComputerRestart}; it arms the read.
 */
export function useRestartRefresh(
  state: ComputerViewState | undefined,
  refresh: () => void,
  onRestarted: (() => void) | undefined,
): (onBack?: () => void) => void {
  const armed = useRef(false);
  const forget = useRef<(() => void) | undefined>(undefined);
  const was = useRef(state);
  useEffect(() => {
    if (armed.current && was.current === 'waking' && state && state !== 'waking') {
      armed.current = false;
      refresh();
      forget.current?.();
    }
    was.current = state;
  }, [state, refresh]);
  return useCallback(
    (onBack?: () => void) => {
      armed.current = true;
      forget.current = onBack;
      onRestarted?.();
    },
    [onRestarted],
  );
}
