import { Code, ConnectError } from '@connectrpc/connect';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
import { vi } from 'vitest';
import type { Mock } from 'vitest';
import { REFRESH_SKEW_MS } from './call-provider.js';
import { createGenerate } from './generate.js';
import type { Provider } from './config.js';
import type { GenerateDeps } from './deps.js';
import type { ProviderAdapter, ProviderReply, ProviderRequest } from './providers/types.js';
import type { Credential, CredentialStore } from './vault.js';
import { mergePart } from './vault-document.js';
import type {
  ApiKeyCredential,
  ConnectionDocument,
  SubscriptionCredential,
} from './vault-document.js';

export const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const OTHER = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
export const KEY = 'sk-ant-secret';
export const NOW = 1_700_000_000_000;

export const okReply: ProviderReply = {
  content: [
    { type: 'text', text: 'Hello' },
    { type: 'text', text: ' world' },
  ],
  stopReason: 'end_turn',
  usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
};

/** An api-key credential fixture. */
export const apiKey = (k = KEY): ApiKeyCredential => ({
  kind: 'api_key',
  apiKey: k,
  keyHint: '',
  connectedAt: 1,
});
/** A subscription credential fixture. */
export const sub = (over: Partial<SubscriptionCredential> = {}): SubscriptionCredential => ({
  kind: 'subscription',
  accessToken: 'at-old',
  refreshToken: 'rt',
  expiresAt: NOW + 10 * REFRESH_SKEW_MS,
  accountId: 'acc',
  label: 'me',
  connectedAt: 1,
  status: 'active',
  ...over,
});
/** Api-key credentials for every provider of one user. */
export const allKeys = (user = ID): Record<string, Credential> => ({
  [`${user}/anthropic`]: apiKey(),
  [`${user}/openai`]: apiKey('sk-openai'),
  [`${user}/openrouter`]: apiKey('sk-or'),
});

/**
 * Build a GenerateRequest fixture.
 * @param over - fields to override.
 * @returns the request.
 */
export function req(over: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    userId: ID,
    agentId: ID,
    taskId: '',
    taskClass: TaskClass.COORDINATOR,
    system: 'sys',
    maxTokens: 0,
    messages: [{ role: MessageRole.USER, text: 'secret prompt' }],
    ...over,
  } as GenerateRequest;
}
/** A stored value: a lone credential (stored in its own mode) or a whole connection document. */
export type Stored = Credential | ConnectionDocument;
/** The stored value read as a connection document, as the real store reads a lone credential. */
export const toDoc = (v: Stored | undefined): ConnectionDocument | undefined =>
  v === undefined || 'authMode' in v ? v : mergePart(undefined, v);
/** The in-memory credential store fake. */
type FakeStore = {
  getConnection: Mock<(u: string, p: string) => Promise<ConnectionDocument | undefined>>;
  put: Mock<(u: string, p: string, c: Credential) => Promise<undefined>>;
  markNeedsReauth: Mock<(u: string, p: string, accessToken: string) => Promise<undefined>>;
  delete: Mock;
  invalidate: Mock;
};
/**
 * Build an in-memory credential store fake.
 * @param creds - credentials or documents keyed by `user/provider`.
 * @returns the fake store.
 */
export function fakeStore(creds: Record<string, Stored>): FakeStore {
  const map = new Map<string, Stored>(Object.entries(creds));
  const store = {
    getConnection: vi.fn(async (u: string, p: string) => toDoc(map.get(`${u}/${p}`))),
    put: vi.fn(async (u: string, p: string, c: Credential) => void map.set(`${u}/${p}`, c)),
    markNeedsReauth: vi.fn(async () => undefined),
    delete: vi.fn(),
    invalidate: vi.fn(),
  };
  return store;
}
/** One provider adapter fake. */
type FakeAdapter = { generate: Mock<ProviderAdapter['generate']>; verify: Mock };
/** A Generate handler and the fakes it is wired to. */
type Setup = {
  handler: ReturnType<typeof createGenerate>;
  adapters: Record<'anthropic' | 'openai' | 'openrouter' | 'chatgpt', FakeAdapter>;
  store: FakeStore;
  oauth: { start: Mock; complete: Mock; refresh: Mock<() => Promise<SubscriptionCredential>> };
  sleep: Mock<() => Promise<undefined>>;
  lines: string[];
};
/**
 * Build a Generate handler wired to fakes.
 * @param generate - the adapters' generate implementation.
 * @param creds - stored credentials.
 * @param catalog - optional model catalogue.
 * @param realStore - a store to use instead of the fake (the returned `store` is still the fake).
 * @param subscriptionProviders - providers whose subscription is available (default: anthropic).
 * @returns the handler and its fakes.
 */
export function setup(
  generate: Mock<ProviderAdapter['generate']>,
  creds: Record<string, Stored> = allKeys(),
  catalog?: GenerateDeps['catalog'],
  realStore?: CredentialStore,
  subscriptionProviders: readonly Provider[] = ['anthropic'],
): Setup {
  const lines: string[] = [];
  const log = (o: object, m: string): void => void lines.push(JSON.stringify({ o, m }));
  // vi.fn(mock) returns that same mock, so each adapter wraps `generate` in its own mock.
  const adapter = () => ({
    generate: vi.fn<ProviderAdapter['generate']>((auth, req) => generate(auth, req)),
    verify: vi.fn(),
  });
  const adapters = {
    anthropic: adapter(),
    openai: adapter(),
    openrouter: adapter(),
    gemini: adapter(),
    chatgpt: adapter(),
  };
  const store = fakeStore(creds);
  const oauth = {
    start: vi.fn(),
    complete: vi.fn(),
    refresh: vi.fn(async () => sub({ accessToken: 'at-new' })),
  };
  const sleep = vi.fn(async () => undefined);
  const handler = createGenerate({
    store: realStore ?? (store as unknown as CredentialStore),
    adapters,
    oauth,
    subscriptionProviders,
    defaults: {
      frontier: [
        { provider: 'anthropic', model: 'big' },
        { provider: 'openai', model: 'gpt-5' },
      ],
      cheap: [{ provider: 'openai', model: 'small' }],
    },
    allowlist: new Set(['openai:gpt-5', 'openrouter:meta/llama:free']),
    ...(catalog === undefined ? {} : { catalog }),
    sleep,
    now: () => NOW,
    logger: { info: log, warn: log },
  });
  return { handler, adapters, store, oauth, sleep, lines };
}
/** An error carrying an HTTP status. */
export const httpErr = (status: number): Error => Object.assign(new Error('x'), { status });
/** The provider request of the first adapter call. */
export const lastRequest = (g: ReturnType<typeof vi.fn>): ProviderRequest =>
  (g.mock.calls[0] as unknown[])[1] as ProviderRequest;
/** Await a promise expected to reject, as a ConnectError. */
export const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
  ConnectError.from(await p.catch((e: unknown) => e));
/** Await a promise expected to reject, returning the Connect code. */
export const codeOf = async (p: Promise<unknown>): Promise<Code> => (await errOf(p)).code;
