/**
 * Real model-gateway dependencies for the model-selection e2e tests: Vault credential store on
 * the stub Vault, real SDK adapters and provider catalogue pointed at the stub provider, and an
 * injected no-op sleep that records the requested backoff delays.
 */
import { createRequire } from 'node:module';
import type { Logger } from '@magnet/service-kit';
import { parseModelRef } from '../../../../services/model-gateway/src/config.js';
import type { ModelRef } from '../../../../services/model-gateway/src/config.js';
import type { GenerateDeps } from '../../../../services/model-gateway/src/generate.js';
import { createProviderCatalog } from '../../../../services/model-gateway/src/provider-catalog.js';
import {
  anthropicClientOptions,
  createAnthropicAdapter,
} from '../../../../services/model-gateway/src/providers/anthropic.js';
import type { AnthropicClient } from '../../../../services/model-gateway/src/providers/anthropic.js';
import { createOpenAICompatAdapter } from '../../../../services/model-gateway/src/providers/openai-compat.js';
import type {
  Flavour,
  OaiClient,
} from '../../../../services/model-gateway/src/providers/openai-compat.js';
import type { ProviderAuth } from '../../../../services/model-gateway/src/providers/types.js';
import { createSubscriptionOAuth } from '../../../../services/model-gateway/src/subscription-oauth.js';
import { createCredentialStore } from '../../../../services/model-gateway/src/vault.js';
import type { StubProvider, StubVault } from './model-e2e-stub-harness.js';

const DEFAULT_FRONTIER =
  'anthropic:claude-sonnet-4-5,openai:gpt-5,openrouter:anthropic/claude-sonnet-4.5,gemini:gemini-4-hydrogen';
const DEFAULT_CHEAP =
  'anthropic:claude-haiku-4-5,openai:gpt-5-mini,openrouter:anthropic/claude-haiku-4.5,gemini:gemini-3.5-flash-lite';
const OAUTH_KEYS = [
  'ANTHROPIC_OAUTH_CLIENT_ID',
  'ANTHROPIC_OAUTH_AUTHORIZE_URL',
  'ANTHROPIC_OAUTH_TOKEN_URL',
  'ANTHROPIC_OAUTH_REDIRECT_URI',
  'OPENAI_OAUTH_CLIENT_ID',
  'OPENAI_OAUTH_AUTHORIZE_URL',
  'OPENAI_OAUTH_TOKEN_URL',
  'OPENAI_OAUTH_REDIRECT_URI',
];

/** Options of the gateway wiring (also the model options of `startE2E`). */
export interface GatewayOptions {
  /** Frontier (COORDINATOR) default list, `provider:model` entries; defaults to the gateway's. */
  frontier?: string[];
  /** Cheap (TRIAGE) default list; defaults to the gateway's. */
  cheap?: string[];
  /** Extra allowlisted `provider:model` keys. */
  allowlist?: string[];
  /** Catalogue cache TTL in ms (default 1h; the clock is real). */
  catalogTtlMs?: number;
}

interface SdkCtor<T> {
  new (opts: Record<string, unknown>): T;
}

/** Load an SDK from model-gateway's own node_modules (platform-api does not depend on them). */
function loadSdk<T>(name: string): SdkCtor<T> {
  const req = createRequire(
    new URL('../../../../services/model-gateway/package.json', import.meta.url),
  );
  const mod = req(name) as { default?: SdkCtor<T> } & SdkCtor<T>;
  return mod.default ?? mod;
}

const refs = (list: string | string[]): ModelRef[] =>
  (Array.isArray(list) ? list : list.split(',')).map((s) => parseModelRef(s.trim()));

/**
 * The real SDK adapters (no retries, global fetch) pointed at the stub provider's routes.
 * @param provider - stub provider.
 * @param logger - gateway logger.
 * @returns the adapters of `GenerateDeps`.
 */
export function stubAdapters(provider: StubProvider, logger: Logger): GenerateDeps['adapters'] {
  const Anthropic = loadSdk<AnthropicClient>('@anthropic-ai/sdk');
  const OpenAI = loadSdk<OaiClient>('openai');
  const compat = (flavour: Flavour, baseURL: string) =>
    createOpenAICompatAdapter({
      flavour,
      logger,
      createClient: (apiKey) =>
        new OpenAI({ apiKey, baseURL, maxRetries: 0, fetch: globalThis.fetch }),
    });
  const anthropic = createAnthropicAdapter({
    createClient: (auth: ProviderAuth) =>
      new Anthropic({
        maxRetries: 0,
        ...anthropicClientOptions(auth),
        baseURL: `${provider.url}/anthropic`,
        fetch: globalThis.fetch,
      }),
  });
  const openai = compat('openai', `${provider.url}/openai/v1`);
  // ChatGPT subscription credentials are out of scope; the chatgpt slot is never used.
  return {
    anthropic,
    openai,
    openrouter: compat('openrouter', `${provider.url}/openrouter/api/v1`),
    gemini: compat('gemini', `${provider.url}/gemini/api/v1`),
    chatgpt: openai,
  };
}

/**
 * Build the gateway dependencies against the stubs.
 * @param vault - stub Vault.
 * @param provider - stub provider.
 * @param opts - default lists, allowlist and catalogue TTL.
 * @param sleeps - receives every backoff delay the gateway asks for (no real waiting).
 * @param logger - gateway logger.
 * @param storeNow - clock of the credential store's cache only (the catalogue keeps Date.now).
 * @returns dependencies for `registerModelGateway`.
 */
export function gatewayDeps(
  vault: StubVault,
  provider: StubProvider,
  opts: GatewayOptions,
  sleeps: number[],
  logger: Logger,
  storeNow: () => number,
): GenerateDeps {
  const store = createCredentialStore({ addr: vault.url, token: vault.token, now: storeNow });
  const cfg = Object.fromEntries(OAUTH_KEYS.map((k) => [k, provider.url])) as never;
  const frontier = refs(opts.frontier ?? DEFAULT_FRONTIER);
  const cheap = refs(opts.cheap ?? DEFAULT_CHEAP);
  const allowlist = new Set(
    [...frontier, ...cheap, ...refs(opts.allowlist ?? [])].map((r) => `${r.provider}:${r.model}`),
  );
  return {
    store,
    adapters: stubAdapters(provider, logger),
    oauth: createSubscriptionOAuth({ store, config: cfg }),
    subscriptionProviders: [],
    defaults: { frontier, cheap },
    allowlist,
    catalog: createProviderCatalog({
      fetch: globalThis.fetch,
      now: Date.now,
      ...(opts.catalogTtlMs === undefined ? {} : { ttlMs: opts.catalogTtlMs }),
      openrouterBaseUrl: `${provider.url}/openrouter/api/v1`,
      geminiBaseUrl: `${provider.url}/gemini/api/v1`,
      anthropicBaseUrl: `${provider.url}/anthropic`,
      openaiBaseUrl: `${provider.url}/openai`,
      logger,
    }),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    logger,
  };
}
