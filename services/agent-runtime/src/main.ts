import { pathToFileURL } from 'node:url';
import { createLogger, loadConfig, startHealthServer } from '@magnet/service-kit';
import type { HealthServer, Logger } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { isRuntimeConfigured, missingRuntimeKeys, startRuntime } from './runtime.js';
import type { RuntimeConfig, RuntimeOverrides } from './runtime.js';

const SERVICE_NAME = 'agent-runtime';

/**
 * Reason the runtime is idle, naming (never printing) the unset keys.
 * @param missing - unset core key names.
 */
export function idleReason(missing: readonly string[]): string {
  return `agent-runtime is not routing messages: ${missing.join(', ')} unset`;
}

/**
 * Start agent-runtime: the health server, plus the Temporal worker and subscribers when
 * DATABASE_URL, REGISTRY_URL and MEMORY_ENGINE_URL are all set. Without them the runtime never
 * runs silently idle: it logs `runtime.disabled` (error) and /healthz answers 503 (#234).
 * @param config - parsed service configuration.
 * @param logger - service logger; created from LOG_LEVEL when omitted.
 * @param overrides - test seam: clients to use instead of the configured ones.
 * @returns the running health server handle (close also stops the runtime).
 */
export async function start(
  config: Config,
  logger: Logger = createLogger(SERVICE_NAME, config.LOG_LEVEL),
  overrides: RuntimeOverrides = {},
): Promise<HealthServer> {
  const missing = missingRuntimeKeys(config);
  const reason = missing.length === 0 ? undefined : idleReason(missing);
  const server = await startHealthServer({
    service: SERVICE_NAME,
    port: config.PORT,
    logger,
    notReady: () => reason,
  });
  if (!isRuntimeConfigured(config)) {
    logger.error({ event: 'runtime.disabled', missing }, `${String(reason)}; chat gets no reply`);
    return server;
  }
  return withRuntime(server, config, logger, overrides);
}

/** Start the runtime behind a running health server; close stops both. */
async function withRuntime(
  server: HealthServer,
  config: RuntimeConfig,
  logger: Logger,
  overrides: RuntimeOverrides,
): Promise<HealthServer> {
  let runtime: Awaited<ReturnType<typeof startRuntime>>;
  try {
    runtime = await startRuntime(config, logger, overrides);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error({ event: 'runtime.failed', reason }, `agent-runtime failed to start: ${reason}`);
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

/**
 * Load the configuration, logging an invalid one as `config.invalid` (error) before throwing,
 * so a startup refusal (for example a partly set RUNTIME_TLS_* trio) is clear in the logs.
 * @param env - environment source.
 * @param logger - service logger.
 * @returns the parsed configuration.
 */
export function loadRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
  logger: Logger = createLogger(SERVICE_NAME, env['LOG_LEVEL'] ?? 'info'),
): Config {
  try {
    return loadConfig(configSchema, env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error({ event: 'config.invalid', reason }, `agent-runtime refused to start: ${reason}`);
    throw error;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const server = await start(loadRuntimeConfig());
  const shutdown = (): void => {
    void server.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
