import { pathToFileURL } from 'node:url';
import { createLogger, loadConfig, startHealthServer } from '@magnet/service-kit';
import type { HealthServer } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';

const SERVICE_NAME = 'tool-mcp-registry';

/**
 * Start tool-mcp-registry.
 * @param config - parsed service configuration.
 * @returns the running health server handle.
 */
export function start(config: Config): Promise<HealthServer> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  return startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const server = await start(loadConfig(configSchema));
  const shutdown = (): void => {
    void server.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
