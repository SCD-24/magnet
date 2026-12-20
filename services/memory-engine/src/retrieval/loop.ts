import type { Logger } from '@magnet/service-kit';
import type { RetrievalSettings } from '../config.js';

export interface IndexLoop {
  readonly enabled: boolean;
  stop(): Promise<void>;
}

interface LoopState {
  stopped: boolean;
  timer: NodeJS.Timeout | undefined;
  inFlight: Promise<void>;
}

const DISABLED: IndexLoop = { enabled: false, stop: () => Promise.resolve() };

function runOnce(run: () => Promise<unknown>, logger: Logger): Promise<void> {
  return run().then(
    () => undefined,
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ event: 'retrieval.loop.run_failed', err: message }, 'indexer run failed');
    },
  );
}

function scheduleRuns(intervalMs: number, logger: Logger, run: () => Promise<unknown>): IndexLoop {
  const state: LoopState = { stopped: false, timer: undefined, inFlight: Promise.resolve() };
  const schedule = (): void => {
    if (state.stopped) return;
    state.timer = setTimeout(() => {
      state.inFlight = runOnce(run, logger).finally(schedule);
    }, intervalMs);
    state.timer.unref();
  };
  schedule();
  logger.info({ event: 'retrieval.loop.started', intervalMs }, 'indexer loop started');
  const stop = async (): Promise<void> => {
    state.stopped = true;
    clearTimeout(state.timer);
    await state.inFlight;
  };
  return { enabled: true, stop };
}

export function startIndexLoop(
  config: Pick<RetrievalSettings, 'enabled' | 'intervalMs'>,
  logger: Logger,
  run: () => Promise<unknown>,
): IndexLoop {
  const { enabled, intervalMs } = config;
  if (!enabled || intervalMs === 0) {
    logger.info({ event: 'retrieval.loop.disabled', enabled, intervalMs }, 'indexer loop disabled');
    return DISABLED;
  }
  return scheduleRuns(intervalMs, logger, run);
}
