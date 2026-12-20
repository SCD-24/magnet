import type { Logger } from '@magnet/service-kit';

export const POLLER_CHECK_INTERVAL_MS = 30_000;

export const TASK_QUEUE_TYPE_ACTIVITY = 2;

export type PollerProbe = (queue: string) => Promise<number>;

export interface PollerMonitorDeps {
  probe: PollerProbe;
  queues: readonly string[];
  logger: Logger;
  intervalMs?: number;
}

export interface PollerMonitor {
  start(): void;
  stop(): void;
  check(): Promise<void>;
}

type QueueState = 'unknown' | 'polled' | 'unpolled' | 'probe_failed';

function logTransition(
  logger: Logger,
  queue: string,
  change: { prev: QueueState | undefined; next: QueueState; detail: Record<string, unknown> },
): void {
  const { prev, next, detail } = change;
  if (prev === next) return;
  if (next === 'unpolled') {
    logger.warn(
      { event: 'temporal.no_pollers', queue },
      `no worker is polling task queue ${queue}: agent steps will fail until one starts`,
    );
  } else if (next === 'polled' && prev !== 'unknown') {
    logger.info({ event: 'temporal.pollers_restored', queue, ...detail }, 'pollers restored');
  } else if (next === 'probe_failed') {
    logger.warn({ event: 'temporal.poller_probe_failed', queue, ...detail }, 'poller probe failed');
  }
}

function checker(deps: PollerMonitorDeps, states: Map<string, QueueState>): () => Promise<void> {
  const { probe, queues, logger } = deps;
  const set = (queue: string, next: QueueState, detail: Record<string, unknown>): void => {
    logTransition(logger, queue, { prev: states.get(queue), next, detail });
    states.set(queue, next);
  };
  const checkQueue = async (queue: string): Promise<void> => {
    try {
      const pollers = await probe(queue);
      set(queue, pollers > 0 ? 'polled' : 'unpolled', { pollers });
    } catch (error) {
      set(queue, 'probe_failed', { err: String(error) });
    }
  };
  return async () => {
    await Promise.all(queues.map(checkQueue));
  };
}

export function createPollerMonitor(deps: PollerMonitorDeps): PollerMonitor {
  const check = checker(deps, new Map(deps.queues.map((q) => [q, 'unknown' as QueueState])));
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    check,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => void check(), deps.intervalMs ?? POLLER_CHECK_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
