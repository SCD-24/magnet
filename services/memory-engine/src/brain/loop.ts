import type { Logger } from '@magnet/service-kit';

export interface BrainLoop {
  readonly enabled: boolean;
  stop(): Promise<void>;
}

export interface BrainLoopOptions {
  readonly intervalMs: number;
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
