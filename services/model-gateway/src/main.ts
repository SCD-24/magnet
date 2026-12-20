import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import type { ConnectRouter } from '@connectrpc/connect';
import {
  createLogger,
  loadConfig,
  readGrpcTls,
  runAsMain,
  startGrpcServer,
  startHealthServer,
} from '@magnet/service-kit';
import type { HealthServer } from '@magnet/service-kit';
import { classDefaultLists, configSchema, modelKey } from './config.js';
import { createChatDecisionAdapter } from './decision/chat.js';
import { createOpenrouterDecisionAdapter } from './decision/openrouter.js';
import { createTypesafeDecisionAdapter } from './decision/typesafe.js';
import type { Config, Provider } from './config.js';
import { registerEmbeddings } from './embed.js';
import { registerModelGateway } from './generate.js';
import type { GenerateDeps } from './generate.js';
import { createProviderCatalog } from './provider-catalog.js';
import { anthropicClientOptions, createAnthropicAdapter } from './providers/anthropic.js';
import { embedCompat } from './providers/embed-compat.js';
import { createGeminiInteractionsAdapter } from './providers/gemini-interactions.js';
import type { AnthropicClient, CacheTtls } from './providers/anthropic.js';
import { createChatgptAdapter } from './providers/openai-chatgpt.js';
import { createOpenAICompatAdapter } from './providers/openai-compat.js';
import type { Flavour, OaiClient } from './providers/openai-compat.js';
import type { ProviderAuth } from './providers/types.js';
import type { DecisionAdapters } from './route-decision.js';
import { createSubscriptionOAuth, subscriptionProviderNames } from './subscription-oauth.js';
import { createCredentialStore } from './vault.js';
import { startTokenRenewal, type TokenRenewal } from './vault-token-renew.js';

const SERVICE_NAME = 'model-gateway';

export interface Running extends HealthServer {
  grpcPort?: number;
}

type Logger = ReturnType<typeof createLogger>;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function compatAdapter(
  flavour: Flavour,
  logger: Logger,
  idleTimeoutMs: number,
  baseURL?: string,
  cacheTtls?: CacheTtls,
) {
  const createClient = (apiKey: string): OaiClient =>
    new OpenAI({
      apiKey,
      maxRetries: 0,
      ...(baseURL === undefined ? {} : { baseURL }),
    }) as unknown as OaiClient;
  return createOpenAICompatAdapter({ flavour, createClient, logger, idleTimeoutMs, cacheTtls });
}

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

function embeddingAdapter(
  flavour: Flavour,
  logger: Logger,
  idleTimeoutMs: number,
  baseURL: string,
  cacheTtls?: CacheTtls,
) {
  return {
    ...compatAdapter(flavour, logger, idleTimeoutMs, baseURL, cacheTtls),
    embed: embedCompat(baseURL, fetch),
  };
}

function geminiAdapter(config: Config, logger: Logger, idle: number, compatBase: string) {
  const compat = embeddingAdapter('gemini', logger, idle, compatBase);
  if (config.GEMINI_API === 'openai_compat') return compat;
  const interactions = createGeminiInteractionsAdapter({
    baseUrl: config.GEMINI_INTERACTIONS_BASE_URL,
    logger,
    idleTimeoutMs: idle,
  });
  return { ...interactions, embed: compat.embed };
}

export function buildAdapters(config: Config, logger: Logger) {
  const idle = config.MODEL_STREAM_IDLE_TIMEOUT_MS;
  const ttls: CacheTtls = {
    stable: config.ANTHROPIC_CACHE_TTL_STABLE,
    conversation: config.ANTHROPIC_CACHE_TTL,
  };
  const openaiBase = `${trimSlash(config.OPENAI_BASE_URL)}/v1`;
  const openrouterBase = config.OPENROUTER_BASE_URL;
  const geminiBase = trimSlash(config.GEMINI_BASE_URL);
  return {
    anthropic: anthropicAdapter(ttls, trimSlash(config.ANTHROPIC_BASE_URL), idle),
    openai: embeddingAdapter('openai', logger, idle, openaiBase),
    openrouter: embeddingAdapter('openrouter', logger, idle, openrouterBase, ttls),
    gemini: geminiAdapter(config, logger, idle, geminiBase),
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
  const deps: GenerateDeps = {
    store,
    adapters: buildAdapters(config, logger),
    oauth: createSubscriptionOAuth({ store, config }),
    subscriptionProviders: subscriptionProviders(config),
    defaults: classDefaultLists(config),
    allowlist: buildAllowlist(config),
    catalog: catalogOf(config, logger),
    intentJudgeMaxConcurrency: config.INTENT_JUDGE_MAX_CONCURRENCY,
    routeMaxConcurrency: config.ROUTE_MAX_CONCURRENCY,
    routeDecisionTimeoutMs: config.ROUTE_DECISION_TIMEOUT_MS,
    sleep,
    logger,
  };
  deps.decision = buildDecisionAdapters(config, deps);
  return deps;
}

export function buildDecisionAdapters(config: Config, deps: GenerateDeps): DecisionAdapters {
  return {
    typesafe: createTypesafeDecisionAdapter({
      store: deps.store,
      baseUrl: config.TYPESAFE_BASE_URL,
    }),
    openrouter: createOpenrouterDecisionAdapter({
      store: deps.store,
      baseUrl: config.OPENROUTER_BASE_URL,
    }),
    chat: createChatDecisionAdapter(deps),
  };
}

function catalogOf(config: Config, logger: Logger) {
  return createProviderCatalog({
    fetch,
    now: Date.now,
    ttlMs: config.MODEL_CATALOG_TTL_MS,
    openrouterBaseUrl: config.OPENROUTER_BASE_URL,
    geminiBaseUrl: config.GEMINI_BASE_URL,
    ...(config.GEMINI_API === 'interactions'
      ? { geminiInteractionsBaseUrl: config.GEMINI_INTERACTIONS_BASE_URL }
      : {}),
    anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
    openaiBaseUrl: config.OPENAI_BASE_URL,
    anthropicCacheTtl: config.ANTHROPIC_CACHE_TTL,
    logger,
  });
}

function subscriptionProviders(config: Config): Provider[] {
  return subscriptionProviderNames(config);
}

function anthropicAdapter(ttls: CacheTtls, baseURL: string, idleTimeoutMs: number) {
  const createClient = (auth: ProviderAuth): AnthropicClient =>
    new Anthropic({
      maxRetries: 0,
      baseURL,
      ...anthropicClientOptions(auth),
    }) as unknown as AnthropicClient;
  return createAnthropicAdapter({
    createClient,
    cacheTtl: ttls.conversation,
    cacheTtlStable: ttls.stable,
    idleTimeoutMs,
  });
}

function buildAllowlist(config: Config): Set<string> {
  const { frontier, cheap } = classDefaultLists(config);
  return new Set([
    ...config.MODEL_ALLOWLIST.map(modelKey),
    ...frontier.map(modelKey),
    ...cheap.map(modelKey),
  ]);
}

function closeThenThrow(health: HealthServer): (err: unknown) => Promise<never> {
  return async (err) => {
    await health.close();
    throw err;
  };
}

function registerServices(router: ConnectRouter, deps: GenerateDeps): void {
  registerModelGateway(router, deps);
  registerEmbeddings(router, deps);
}

async function startRpc(
  config: Config,
  logger: Logger,
  health: HealthServer,
  vaultAddr: string,
  vaultToken: string,
): Promise<Running> {
  const deps = buildDeps(config, logger, vaultAddr, vaultToken);
  const tls = readGrpcTls(config);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: (router) => registerServices(router, deps),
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

export async function start(config: Config): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const live: { renewal?: TokenRenewal } = {};
  const health = await startHealthServer({
    service: SERVICE_NAME,
    port: config.PORT,
    logger,
    notReady: () => live.renewal?.notReady(),
  });
  const { VAULT_ADDR: addr, VAULT_TOKEN: token } = config;
  if (addr === undefined || token === undefined) {
    logger.warn('VAULT_ADDR/VAULT_TOKEN not set; gRPC ModelGateway server disabled');
    return health;
  }
  const running = await startRpc(config, logger, health, addr, token);
  const started = startTokenRenewal({ addr, token, logger });
  live.renewal = started;
  return {
    ...running,
    close: async () => {
      started.stop();
      await running.close();
    },
  };
}

await runAsMain(import.meta.url, () => start(loadConfig(configSchema)));
