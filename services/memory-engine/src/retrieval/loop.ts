import { startPeriodicLoop } from '@magnet/service-kit';
import type { Logger, PeriodicLoop } from '@magnet/service-kit';
import type { RetrievalSettings } from '../config.js';

export type IndexLoop = PeriodicLoop;

export function startIndexLoop(
  config: Pick<RetrievalSettings, 'enabled' | 'intervalMs'>,
  logger: Logger,
  run: () => Promise<unknown>,
): IndexLoop {
  const { enabled, intervalMs } = config;
  if (!enabled || intervalMs === 0) {
    logger.info({ event: 'retrieval.loop.disabled', enabled, intervalMs }, 'indexer loop disabled');
    return { enabled: false, stop: () => Promise.resolve() };
  }
  const loop = startPeriodicLoop({
    intervalMs,
    run,
    logger,
    errorEvent: 'retrieval.loop.run_failed',
    errorMessage: 'indexer run failed',
  });
  logger.info({ event: 'retrieval.loop.started', intervalMs }, 'indexer loop started');
  return loop;
}
