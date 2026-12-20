import { createLogger, loadConfig, runAsMain, startHealthServer } from '@magnet/service-kit';
import type { HealthServer, Logger } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { isRuntimeConfigured, missingRuntimeKeys, startRuntime } from './runtime.js';
import type { RuntimeConfig, RuntimeOverrides } from './runtime.js';

const SERVICE_NAME = 'agent-runtime';

export function idleReason(missing: readonly string[]): string {
  return `agent-runtime is not routing messages: ${missing.join(', ')} unset`;
}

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

await runAsMain(import.meta.url, () => start(loadRuntimeConfig()));
