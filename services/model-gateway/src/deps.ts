import { isUserUlid } from '@magnet/runtime-contracts';
import type { MODEL_GATEWAY_CALLERS } from './callers.js';
import type { ModelRef, Provider } from './config.js';
import type { ProviderCatalog } from './provider-catalog.js';
import type { ProviderAdapter } from './providers/types.js';
import type { DecisionAdapters } from './route-decision.js';
import type { SubscriptionOAuth } from './subscription-oauth.js';
import type { Credential, CredentialStore, UserSecretStore } from './vault.js';

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** True when the value is a ULID. */
export const isUlid = (v: string): boolean => ULID_RE.test(v);

/** True when the value is a ULID that is not the reserved system user id. */
export const isUserId = (v: string): boolean => isUserUlid(v);

/** Provider adapters; `chatgpt` serves OpenAI subscription (OAuth) credentials. */
export interface Adapters {
  anthropic: ProviderAdapter;
  openai: ProviderAdapter;
  openrouter: ProviderAdapter;
  gemini: ProviderAdapter;
  chatgpt: ProviderAdapter;
}

/** Dependencies shared by the ModelGateway and ProviderConnections handlers. */
export interface GenerateDeps {
  /** User-secret methods are present on the production store (createCredentialStore). */
  store: CredentialStore & Partial<UserSecretStore>;
  adapters: Adapters;
  oauth: SubscriptionOAuth;
  /** Providers with a configured OAuth client id (subscription sign-in available). */
  subscriptionProviders: readonly Provider[];
  /** Ordered preference lists; the first entry whose provider the user connected wins. */
  defaults: { frontier: ModelRef[]; cheap: ModelRef[] };
  /** Allowed explicit `provider:model` keys (class defaults are always allowed). */
  allowlist: Set<string>;
  /** Per-provider model catalogue; when absent only defaults and the allowlist apply. */
  catalog?: ProviderCatalog;
  sleep: (ms: number) => Promise<void>;
  /** Override the allowed caller SPIFFE IDs per ModelGateway RPC (tests); default MODEL_GATEWAY_CALLERS. */
  callers?: Partial<Record<keyof typeof MODEL_GATEWAY_CALLERS, readonly string[]>>;
  /** Concurrent IntentJudge calls allowed (own pool, default 8); a full pool is ResourceExhausted. */
  intentJudgeMaxConcurrency?: number;
  /** Decision adapters for RouteModel / ListDecisionModels; when absent no decider runs. */
  decision?: DecisionAdapters;
  /** Concurrent RouteModel decisions (own pool, default 8); a full pool uses the hint rule. */
  routeMaxConcurrency?: number;
  /** Per-decision timeout in ms (default 3000); a timeout uses the hint rule. */
  routeDecisionTimeoutMs?: number;
  /** Clock in epoch ms (default Date.now). */
  now?: () => number;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

/**
 * Pick the adapter for a credential (OpenAI subscriptions use the ChatGPT backend).
 * @param adapters - all adapters.
 * @param provider - the provider.
 * @param cred - the stored credential.
 * @returns the adapter to call.
 */
export function adapterFor(
  adapters: Adapters,
  provider: Provider,
  cred: Credential,
): ProviderAdapter {
  if (provider === 'openai' && cred.kind === 'subscription') return adapters.chatgpt;
  return adapters[provider];
}
