/** Schedules the retrieval indexer: one run per interval, never two at once. */
import type { Logger } from '@magnet/service-kit';
import type { RetrievalSettings } from '../config.js';

/** Handle to a running loop. */
export interface IndexLoop {
  /** Whether runs are scheduled; false when the flag is off or the interval is 0. */
  readonly enabled: boolean;
  /** Cancel the next run and wait for one in flight to finish. */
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

/** Schedules the runs: one interval after start, then one interval after each run ends. */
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

/**
 * Start the indexer loop. The first run starts one interval after the call, and each later run
 * one interval after the previous one ended, so runs never overlap.
 * @param config - the retrieval view of the configuration: the flag and the pause between runs.
 * @param logger - service logger.
 * @param run - one indexer run; a rejection is logged and the loop carries on.
 * @returns the loop handle; a disabled no-op handle when the flag is off or the interval is 0.
 */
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
