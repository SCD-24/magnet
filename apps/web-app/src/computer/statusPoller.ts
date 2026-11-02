import type { ComputerStatus, ComputerViewState } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';

/** Poll interval while the computer is waking. */
export const WAKING_POLL_MS = 3000;
/** Poll interval while the computer runs (agent or user holds the input lock). */
export const RUNNING_POLL_MS = 15000;
/** Retry interval after a failed status read. */
export const ERROR_POLL_MS = 15000;
/**
 * Poll interval while the computer sleeps or is offline. Slow, because a status read never wakes
 * it, but short enough that a wake by an agent shows without a reload.
 */
export const SLEEP_POLL_MS = 30000;

/**
 * How long to wait before reading the status again.
 * @param state - last seen state.
 * @returns milliseconds until the next read.
 */
export function pollDelay(state: ComputerViewState): number {
  if (state === 'waking') return WAKING_POLL_MS;
  if (state === 'agent' || state === 'user') return RUNNING_POLL_MS;
  return SLEEP_POLL_MS;
}

/** Inputs of {@link startStatusPoller}. */
export interface PollerOptions {
  api: ComputerApi;
  agentId: string;
  onStatus: (status: ComputerStatus) => void;
  onError: (error: unknown) => void;
}

/** Controls of a running poller. */
export interface StatusPoller {
  /** Reads now (unless the document is hidden) and schedules the next read from the result. */
  read: () => void;
  /** Replaces the pending read with one after `delay` ms, or none for null. */
  schedule: (delay: number | null) => void;
  /** Stops for good: no more reads, timers or listeners. */
  stop: () => void;
}

/** A poller that does nothing, for before the first start and after stop. */
export const IDLE_POLLER: StatusPoller = {
  read: () => undefined,
  schedule: () => undefined,
  stop: () => undefined,
};

/** Reads an agent's computer status and keeps reading on the {@link pollDelay} rhythm. */
class Poller implements StatusPoller {
  private cancelled = false;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: PollerOptions) {
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  readonly read = (): void => {
    clearTimeout(this.timer);
    if (document.hidden) return;
    const mine = ++this.generation;
    const { api, agentId, onStatus, onError } = this.options;
    api.getComputerStatus(agentId).then(
      (status) => this.settle(mine, () => onStatus(status), pollDelay(status.state)),
      (error: unknown) => this.settle(mine, () => onError(error), ERROR_POLL_MS),
    );
  };

  readonly schedule = (delay: number | null): void => {
    clearTimeout(this.timer);
    if (delay !== null && !this.cancelled) this.timer = setTimeout(this.read, delay);
  };

  readonly stop = (): void => {
    this.cancelled = true;
    clearTimeout(this.timer);
    document.removeEventListener('visibilitychange', this.onVisibility);
  };

  /** Applies a result unless a newer read started or the poller stopped, then plans the next read. */
  private settle(mine: number, apply: () => void, next: number | null): void {
    if (this.cancelled || mine !== this.generation) return;
    apply();
    this.schedule(next);
  }

  private readonly onVisibility = (): void => {
    if (document.hidden) clearTimeout(this.timer);
    else this.read();
  };
}

/**
 * Starts reading an agent's computer status. Reads pause while the document is hidden and resume
 * with a read when it is visible again; a read that finishes after a newer one started, or after
 * stop, is dropped.
 * @param options - api, agent and result callbacks.
 * @returns the poller's controls; the first read has already started.
 */
export function startStatusPoller(options: PollerOptions): StatusPoller {
  const poller = new Poller(options);
  poller.read();
  return poller;
}
