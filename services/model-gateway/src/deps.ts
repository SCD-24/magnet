import { isUserUlid } from '@magnet/runtime-contracts';
import type { MODEL_GATEWAY_CALLERS } from './callers.js';
import type { ModelRef, Provider } from './config.js';
import type { ProviderCatalog } from './provider-catalog.js';
import type { ProviderAdapter } from './providers/types.js';
import type { DecisionAdapters } from './route-decision.js';
import type { SubscriptionOAuth } from './subscription-oauth.js';
import type { Credential, CredentialStore, UserSecretStore } from './vault.js';

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const isUlid = (v: string): boolean => ULID_RE.test(v);

export const isUserId = (v: string): boolean => isUserUlid(v);

export interface Adapters {
  anthropic: ProviderAdapter;
  openai: ProviderAdapter;
  openrouter: ProviderAdapter;
  gemini: ProviderAdapter;
  chatgpt: ProviderAdapter;
}

export interface GenerateDeps {
  store: CredentialStore & Partial<UserSecretStore>;
  adapters: Adapters;
  oauth: SubscriptionOAuth;
  subscriptionProviders: readonly Provider[];
  defaults: { frontier: ModelRef[]; cheap: ModelRef[] };
  allowlist: Set<string>;
  catalog?: ProviderCatalog;
  sleep: (ms: number) => Promise<void>;
  callers?: Partial<Record<keyof typeof MODEL_GATEWAY_CALLERS, readonly string[]>>;
  intentJudgeMaxConcurrency?: number;
  decision?: DecisionAdapters;
  routeMaxConcurrency?: number;
  routeDecisionTimeoutMs?: number;
  now?: () => number;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

export function adapterFor(
  adapters: Adapters,
  provider: Provider,
  cred: Credential,
): ProviderAdapter {
  if (provider === 'openai' && cred.kind === 'subscription') return adapters.chatgpt;
  return adapters[provider];
}
