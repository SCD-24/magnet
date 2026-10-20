import type { Logger } from '@magnet/service-kit';
import type { Config } from './config.js';

/** Warns when web_search is configured but no provider-connections client can check keys. */
export function warnWebSearchUnreachable(
  config: Pick<Config, 'WEB_SEARCH_PROVIDER'>,
  providerConnections: unknown,
  logger: Logger,
): void {
  if (config.WEB_SEARCH_PROVIDER && !providerConnections) {
    logger.warn(
      { event: 'web_search.unreachable' },
      'WEB_SEARCH_PROVIDER is set but MODEL_GATEWAY_URL is not: web_search cannot check keys',
    );
  }
}
