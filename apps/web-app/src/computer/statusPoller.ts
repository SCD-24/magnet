import type { ComputerStatus, ComputerViewState } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';

export const WAKING_POLL_MS = 3000;
export const RUNNING_POLL_MS = 15000;
export const ERROR_POLL_MS = 15000;
export const SLEEP_POLL_MS = 30000;

export function pollDelay(state: ComputerViewState): number {
  if (state === 'waking') return WAKING_POLL_MS;
  if (state === 'agent' || state === 'user') return RUNNING_POLL_MS;
  return SLEEP_POLL_MS;
}

export interface PollerOptions {
  api: ComputerApi;
  agentId: string;
  onStatus: (status: ComputerStatus) => void;
  onError: (error: unknown) => void;
}

export interface StatusPoller {
  read: () => void;
  schedule: (delay: number | null) => void;
  stop: () => void;
}

export const IDLE_POLLER: StatusPoller = {
  read: () => undefined,
  schedule: () => undefined,
  stop: () => undefined,
};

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

export function startStatusPoller(options: PollerOptions): StatusPoller {
  const poller = new Poller(options);
  poller.read();
  return poller;
}
