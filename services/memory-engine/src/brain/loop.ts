/** Schedules the offline brain job: one run per interval, never two at once. */
import type { Logger } from '@magnet/service-kit';

/** Handle to a running loop. */
export interface BrainLoop {
  /** Whether runs are scheduled; false when the interval is 0. */
  readonly enabled: boolean;
  /** Cancel the next run and wait for one in flight to finish. */
  stop(): Promise<void>;
}

/** Options for startBrainLoop. */
export interface BrainLoopOptions {
  /** Milliseconds between the end of one run and the start of the next; 0 disables the loop. */
  readonly intervalMs: number;
  /** One job run; a rejection is logged and the loop carries on. */
  readonly run: () => Promise<unknown>;
  readonly logger: Logger;
}

interface LoopState {
  stopped: boolean;
  timer: NodeJS.Timeout | undefined;
  inFlight: Promise<void>;
}

const DISABLED: BrainLoop = { enabled: false, stop: () => Promise.resolve() };

function runOnce({ run, logger }: BrainLoopOptions): Promise<void> {
  return run().then(
    () => undefined,
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ event: 'brain.loop.run_failed', err: message }, 'brain job run failed');
    },
  );
}

/**
 * Start the brain job loop. The first run starts one interval after the call, and each later run
 * one interval after the previous one ended, so runs never overlap.
 * @param options - interval, the run, and the logger.
 * @returns the loop handle; a disabled no-op handle when intervalMs is 0.
 */
export function startBrainLoop(options: BrainLoopOptions): BrainLoop {
  const { intervalMs, logger } = options;
  if (intervalMs === 0) {
    logger.info({ event: 'brain.loop.disabled' }, 'brain job loop disabled');
    return DISABLED;
  }
  const state: LoopState = { stopped: false, timer: undefined, inFlight: Promise.resolve() };
  const schedule = (): void => {
    if (state.stopped) return;
    state.timer = setTimeout(() => {
      state.inFlight = runOnce(options).finally(schedule);
    }, intervalMs);
    state.timer.unref();
  };
  schedule();
  logger.info({ event: 'brain.loop.started', intervalMs }, 'brain job loop started');
  const stop = async (): Promise<void> => {
    state.stopped = true;
    clearTimeout(state.timer);
    await state.inFlight;
  };
  return { enabled: true, stop };
}
