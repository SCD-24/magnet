import { startPeriodicLoop } from '@magnet/service-kit';
import type { Logger, PeriodicLoop } from '@magnet/service-kit';

export type BrainLoop = PeriodicLoop;

export interface BrainLoopOptions {
  readonly intervalMs: number;
  readonly run: () => Promise<unknown>;
  readonly logger: Logger;
}

export function startBrainLoop(options: BrainLoopOptions): BrainLoop {
  const { intervalMs, logger, run } = options;
  if (intervalMs === 0) {
    logger.info({ event: 'brain.loop.disabled' }, 'brain job loop disabled');
    return { enabled: false, stop: () => Promise.resolve() };
  }
  const loop = startPeriodicLoop({
    intervalMs,
    run,
    logger,
    errorEvent: 'brain.loop.run_failed',
    errorMessage: 'brain job run failed',
  });
  logger.info({ event: 'brain.loop.started', intervalMs }, 'brain job loop started');
  return loop;
}
