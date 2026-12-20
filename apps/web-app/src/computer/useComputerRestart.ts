import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerViewState } from '@magnet/api-contract';
import type { ComputerApi, SharedComputerApi } from '../computerApi';
import { useMounted } from '../useMounted';

const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;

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

export interface RestartControl {
  restarting: boolean;
  message: string;
  restart: (confirmStopPrograms: boolean, isolated?: boolean, resetSystemDisk?: boolean) => void;
  clear: () => void;
}

export type RestartTarget =
  { api: ComputerApi; agentId: string } | { api: SharedComputerApi; agentId?: undefined };

export type ComputerRestartOptions = RestartTarget & {
  onSettled: () => void;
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

function send(options: RestartTarget, confirmStopPrograms: boolean, reset: boolean) {
  const body = {
    confirm_stop_programs: confirmStopPrograms,
    ...(reset ? { reset_system_disk: true } : {}),
  };
  return options.agentId === undefined
    ? options.api.restartComputer(body)
    : options.api.restartComputer(options.agentId, body);
}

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
