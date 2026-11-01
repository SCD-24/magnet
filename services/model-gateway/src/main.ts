import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import type { HealthServer } from '@magnet/service-kit';
import { configSchema, modelKey } from './config.js';
import type { Config, Provider } from './config.js';
import { registerModelGateway } from './generate.js';
import type { GenerateDeps } from './generate.js';
import { createProviderCatalog } from './provider-catalog.js';
import { anthropicClientOptions, createAnthropicAdapter } from './providers/anthropic.js';
import type { AnthropicClient } from './providers/anthropic.js';
import { createChatgptAdapter } from './providers/openai-chatgpt.js';
import { createOpenAICompatAdapter } from './providers/openai-compat.js';
import type { Flavour, OaiClient } from './providers/openai-compat.js';
import type { ProviderAuth } from './providers/types.js';
import { createSubscriptionOAuth } from './subscription-oauth.js';
import { createCredentialStore } from './vault.js';

const SERVICE_NAME = 'model-gateway';

/** Handle to the running servers. */
export interface Running extends HealthServer {
  /** gRPC port, when VAULT_ADDR and VAULT_TOKEN are configured. */
  grpcPort?: number;
}

type Tls = NonNullable<Parameters<typeof startGrpcServer>[0]['tls']>;
type Logger = ReturnType<typeof createLogger>;

function tlsOf(config: Config): Tls | undefined {
  const { GRPC_TLS_CERT: cert, GRPC_TLS_KEY: key, GRPC_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function compatAdapter(flavour: Flavour, logger: Logger, idleTimeoutMs: number, baseURL?: string) {
  const createClient = (apiKey: string): OaiClient =>
    new OpenAI({
      apiKey,
      maxRetries: 0,
      ...(baseURL === undefined ? {} : { baseURL }),
    }) as unknown as OaiClient;
  return createOpenAICompatAdapter({ flavour, createClient, logger, idleTimeoutMs });
}

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

/**
 * Build the provider adapters; Anthropic and OpenAI honour `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`.
 * @param config - parsed service configuration.
 * @param logger - service logger.
 * @returns adapters keyed by provider.
 */
export function buildAdapters(config: Config, logger: Logger) {
  const idle = config.MODEL_STREAM_IDLE_TIMEOUT_MS;
  return {
    anthropic: anthropicAdapter(
      config.ANTHROPIC_CACHE_TTL,
      trimSlash(config.ANTHROPIC_BASE_URL),
      idle,
    ),
    openai: compatAdapter('openai', logger, idle, `${trimSlash(config.OPENAI_BASE_URL)}/v1`),
    openrouter: compatAdapter('openrouter', logger, idle, config.OPENROUTER_BASE_URL),
    chatgpt: createChatgptAdapter({ baseUrl: config.CHATGPT_BASE_URL, logger }),
  };
}

function buildDeps(
  config: Config,
  logger: Logger,
  vaultAddr: string,
  vaultToken: string,
): GenerateDeps {
  const store = createCredentialStore({ addr: vaultAddr, token: vaultToken });
  return {
    store,
    adapters: buildAdapters(config, logger),
    oauth: createSubscriptionOAuth({ store, config }),
    subscriptionProviders: subscriptionProviders(config),
    defaults: { frontier: config.MODEL_FRONTIER, cheap: config.MODEL_CHEAP },
    allowlist: buildAllowlist(config),
    catalog: catalogOf(config, logger),
    intentJudgeMaxConcurrency: config.INTENT_JUDGE_MAX_CONCURRENCY,
    sleep,
    logger,
  };
}

function catalogOf(config: Config, logger: Logger) {
  return createProviderCatalog({
    fetch,
    now: Date.now,
    ttlMs: config.MODEL_CATALOG_TTL_MS,
    openrouterBaseUrl: config.OPENROUTER_BASE_URL,
    anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
    openaiBaseUrl: config.OPENAI_BASE_URL,
    anthropicCacheTtl: config.ANTHROPIC_CACHE_TTL,
    logger,
  });
}

/** Providers whose subscription sign-in is configured (non-empty OAuth client id). */
function subscriptionProviders(config: Config): Provider[] {
  const out: Provider[] = [];
  if (config.ANTHROPIC_OAUTH_CLIENT_ID !== '') out.push('anthropic');
  if (config.OPENAI_OAUTH_CLIENT_ID !== '') out.push('openai');
  return out;
}

/** Anthropic adapter: SDK retries off, the gateway owns the retry loop. */
function anthropicAdapter(
  cacheTtl: Config['ANTHROPIC_CACHE_TTL'],
  baseURL: string,
  idleTimeoutMs: number,
) {
  const createClient = (auth: ProviderAuth): AnthropicClient =>
    new Anthropic({
      maxRetries: 0,
      baseURL,
      ...anthropicClientOptions(auth),
    }) as unknown as AnthropicClient;
  return createAnthropicAdapter({ createClient, cacheTtl, idleTimeoutMs });
}

/** Explicitly allowlisted models plus the two task-class defaults, as provider:model keys. */
function buildAllowlist(config: Config): Set<string> {
  return new Set([
    ...config.MODEL_ALLOWLIST.map(modelKey),
    ...config.MODEL_FRONTIER.map(modelKey),
    ...config.MODEL_CHEAP.map(modelKey),
  ]);
}

function closeThenThrow(health: HealthServer): (err: unknown) => Promise<never> {
  return async (err) => {
    await health.close();
    throw err;
  };
}

async function startRpc(
  config: Config,
  logger: Logger,
  health: HealthServer,
  vaultAddr: string,
  vaultToken: string,
): Promise<Running> {
  const deps = buildDeps(config, logger, vaultAddr, vaultToken);
  const tls = tlsOf(config);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: (router) => registerModelGateway(router, deps),
    ...(tls === undefined ? {} : { tls }),
  }).catch(closeThenThrow(health));
  return {
    port: health.port,
    grpcPort: grpc.port,
    close: async () => {
      await grpc.close();
      await health.close();
    },
  };
}

/**
 * Start model-gateway: health server, plus gRPC ModelGateway when Vault is configured.
 * @param config - parsed service configuration.
 * @returns the running servers handle.
 */
export async function start(config: Config): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  const { VAULT_ADDR: addr, VAULT_TOKEN: token } = config;
  if (addr === undefined || token === undefined) {
    logger.warn('VAULT_ADDR/VAULT_TOKEN not set; gRPC ModelGateway server disabled');
    return health;
  }
  return startRpc(config, logger, health, addr, token);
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
