import { pathToFileURL } from 'node:url';
import { createLogger, loadConfig, startHealthServer } from '@magnet/service-kit';
import type { HealthServer } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { isRuntimeConfigured, startRuntime } from './runtime.js';

const SERVICE_NAME = 'agent-runtime';

/**
 * Start agent-runtime: the health server, plus the Temporal worker and subscriber
 * when DATABASE_URL, REGISTRY_URL and MEMORY_ENGINE_URL are all set.
 * @param config - parsed service configuration.
 * @returns the running health server handle (close also stops the runtime).
 */
export async function start(config: Config): Promise<HealthServer> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const server = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  if (!isRuntimeConfigured(config)) {
    return server;
  }
  let runtime: Awaited<ReturnType<typeof startRuntime>>;
  try {
    runtime = await startRuntime(config, logger);
  } catch (error) {
    await server.close();
    throw error;
  }
  return {
    ...server,
    async close() {
      await runtime.close();
      await server.close();
    },
  };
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
