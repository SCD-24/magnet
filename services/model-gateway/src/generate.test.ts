import { Code, ConnectError } from '@connectrpc/connect';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { REFRESH_SKEW_MS } from './call-provider.js';
import { BACKOFF_BASE_MS, DEFAULT_MAX_TOKENS, MAX_RETRIES, createGenerate } from './generate.js';
import type { ProviderReply, ProviderRequest } from './providers/types.js';
import type { Credential, CredentialStore } from './vault.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
const KEY = 'sk-ant-secret';
const NOW = 1_700_000_000_000;

const okReply: ProviderReply = {
  content: [
    { type: 'text', text: 'Hello' },
    { type: 'text', text: ' world' },
  ],
  stopReason: 'end_turn',
  usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
};

const apiKey = (k = KEY): Credential => ({
  kind: 'api_key',
  apiKey: k,
  keyHint: '',
  connectedAt: 1,
});
const sub = (over: Partial<Extract<Credential, { kind: 'subscription' }>> = {}): Credential => ({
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
const allKeys = (user = ID): Record<string, Credential> => ({
  [`${user}/anthropic`]: apiKey(),
  [`${user}/openai`]: apiKey('sk-openai'),
  [`${user}/openrouter`]: apiKey('sk-or'),
});

function req(over: Partial<GenerateRequest> = {}): GenerateRequest {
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
function fakeStore(creds: Record<string, Credential>) {
  const map = new Map(Object.entries(creds));
  const store = {
    get: vi.fn(async (u: string, p: string) => map.get(`${u}/${p}`)),
    put: vi.fn(async (u: string, p: string, c: Credential) => void map.set(`${u}/${p}`, c)),
    delete: vi.fn(),
    invalidate: vi.fn(),
  };
  return store;
}
function setup(generate: ReturnType<typeof vi.fn>, creds = allKeys()) {
  const lines: string[] = [];
  const log = (o: object, m: string): void => void lines.push(JSON.stringify({ o, m }));
  const adapter = () => ({ generate: vi.fn(generate), verify: vi.fn() });
  const adapters = {
    anthropic: adapter(),
    openai: adapter(),
    openrouter: adapter(),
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
    store: store as unknown as CredentialStore,
    adapters,
    oauth,
    subscriptionProviders: [],
    defaults: {
      frontier: [
        { provider: 'anthropic', model: 'big' },
        { provider: 'openai', model: 'gpt-5' },
      ],
      cheap: [{ provider: 'openai', model: 'small' }],
    },
    allowlist: new Set(['openai:gpt-5', 'openrouter:meta/llama:free']),
    sleep,
    now: () => NOW,
    logger: { info: log, warn: log },
  });
  return { handler, adapters, store, oauth, sleep, lines };
}
const httpErr = (status: number): Error => Object.assign(new Error('x'), { status });
const lastRequest = (g: ReturnType<typeof vi.fn>): ProviderRequest =>
  (g.mock.calls[0] as unknown[])[1] as ProviderRequest;
const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
  ConnectError.from(await p.catch((e: unknown) => e));
const codeOf = async (p: Promise<unknown>): Promise<Code> => (await errOf(p)).code;

describe('Generate', () => {
  it('succeeds with the user key, maps model, defaults max_tokens, logs no prompt/key', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters, lines } = setup(generate);
    const res = await handler(req());
    expect(res).toEqual({
      text: 'Hello world',
      model: 'big',
      provider: 'anthropic',
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      blocks: [
        { block: { case: 'text', value: 'Hello' } },
        { block: { case: 'text', value: ' world' } },
      ],
      stopReason: 'end_turn',
    });
    expect(adapters.anthropic.generate).toHaveBeenCalledWith(
      { kind: 'api_key', apiKey: KEY },
      expect.objectContaining({
        model: 'big',
        system: 'sys',
        context: '',
        maxTokens: DEFAULT_MAX_TOKENS,
        tools: [],
        messages: [{ role: 'user', content: 'secret prompt' }],
      }),
    );
    expect(lines.join('')).not.toMatch(/secret prompt|sk-ant/);
  });

  it('fails provider_not_connected when the user has no connection', async () => {
    const { handler, adapters } = setup(vi.fn(), {});
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_not_connected']);
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
  });

  it('fails provider_needs_reauth when a default provider needs reauth', async () => {
    const creds = { [`${ID}/anthropic`]: sub({ status: 'needs_reauth' }) };
    const { handler } = setup(vi.fn(), creds);
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_needs_reauth']);
  });

  it('chooses the first connected entry of the class list', async () => {
    const creds = { [`${ID}/openai`]: apiKey('sk-openai') };
    const { handler, adapters } = setup(
      vi.fn(async () => okReply),
      creds,
    );
    const res = await handler(req());
    expect([res.provider, res.model]).toEqual(['openai', 'gpt-5']);
    expect(adapters.openai.generate).toHaveBeenCalledTimes(1);
  });

  it('uses the cheap default (and its provider) for TRIAGE', async () => {
    const { handler } = setup(vi.fn(async () => okReply));
    const res = await handler(req({ taskClass: TaskClass.TRIAGE }));
    expect([res.provider, res.model]).toEqual(['openai', 'small']);
  });

  it('routes allowlisted explicit models per provider', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
    const b = await handler(req({ provider: 'openrouter', model: 'meta/llama:free' }));
    expect([b.provider, b.model]).toEqual(['openrouter', 'meta/llama:free']);
    expect(adapters.openrouter.generate).toHaveBeenCalledTimes(1);
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
  });

  it('refuses a pinned model whose provider is not connected', async () => {
    const creds = { [`${ID}/anthropic`]: apiKey() };
    const { handler, adapters } = setup(vi.fn(), creds);
    const err = await errOf(handler(req({ provider: 'openrouter', model: 'meta/llama:free' })));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_not_connected']);
    expect(adapters.openrouter.generate).not.toHaveBeenCalled();
  });

  it('allows an explicit class default but denies non-allowlisted models', async () => {
    const { handler } = setup(vi.fn(async () => okReply));
    expect((await handler(req({ provider: 'anthropic', model: 'big' }))).model).toBe('big');
    const denied = handler(req({ provider: 'openai', model: 'gpt-evil' }));
    expect(await codeOf(denied)).toBe(Code.PermissionDenied);
  });

  it("never uses user A's credential for user B", async () => {
    const { handler, adapters, store } = setup(
      vi.fn(async () => okReply),
      allKeys(ID),
    );
    const err = await errOf(handler(req({ userId: OTHER })));
    expect(err.rawMessage).toBe('provider_not_connected');
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
    const users = store.get.mock.calls.map((c) => c[0]);
    expect(new Set(users)).toEqual(new Set([OTHER]));
  });

  it('rejects a non-ULID user_id before any Vault access', async () => {
    const { handler, store } = setup(vi.fn());
    expect(await codeOf(handler(req({ userId: 'nope' })))).toBe(Code.InvalidArgument);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('reports provider_needs_reauth for a pinned needs_reauth subscription', async () => {
    const creds = { [`${ID}/openai`]: sub({ status: 'needs_reauth' }) };
    const { handler } = setup(vi.fn(), creds);
    const err = await errOf(handler(req({ provider: 'openai', model: 'gpt-5' })));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_needs_reauth']);
  });

  it('refreshes an expired subscription before calling the chatgpt adapter', async () => {
    const creds = { [`${ID}/openai`]: sub({ expiresAt: NOW + REFRESH_SKEW_MS - 1 }) };
    const { handler, adapters, oauth } = setup(
      vi.fn(async () => okReply),
      creds,
    );
    await handler(req({ provider: 'openai', model: 'gpt-5' }));
    expect(oauth.refresh).toHaveBeenCalledWith(ID, 'openai');
    expect(adapters.chatgpt.generate).toHaveBeenCalledWith(
      { kind: 'oauth', accessToken: 'at-new', accountId: 'acc' },
      expect.anything(),
    );
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('refreshes once and retries when a subscription call returns 401', async () => {
    const creds = { [`${ID}/anthropic`]: sub() };
    const generate = vi.fn().mockRejectedValueOnce(httpErr(401)).mockResolvedValue(okReply);
    const { handler, oauth, adapters } = setup(generate, creds);
    await handler(req());
    expect(oauth.refresh).toHaveBeenCalledTimes(1);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
  });

  it('rejects half-specified and unknown providers', async () => {
    const { handler } = setup(vi.fn());
    for (const over of [
      { provider: 'openai' },
      { model: 'gpt-5' },
      { provider: 'bogus', model: 'x' },
    ]) {
      expect(await codeOf(handler(req(over)))).toBe(Code.InvalidArgument);
    }
  });

  it('passes context and cache tokens through, never logging context', async () => {
    const generate = vi.fn(async () => ({
      ...okReply,
      usage: { inputTokens: 100, outputTokens: 2, cacheReadTokens: 60, cacheWriteTokens: 30 },
    }));
    const { handler, lines, adapters } = setup(generate);
    const res = await handler(req({ context: 'private memory fact' }));
    expect(lastRequest(adapters.anthropic.generate).context).toBe('private memory fact');
    expect(lastRequest(adapters.anthropic.generate).prefixHash).toMatch(/^[0-9a-f]{32}$/);
    expect([res.inputTokens, res.cacheReadTokens, res.cacheWriteTokens]).toEqual([100, 60, 30]);
    const logged = lines.join('');
    expect(logged).toContain('"cacheReadTokens":60');
    expect(logged).not.toMatch(/private memory fact|sys"|secret prompt/);
  });

  it('retries 5xx then succeeds', async () => {
    const generate = vi.fn().mockRejectedValueOnce(httpErr(503)).mockResolvedValue(okReply);
    const { handler, sleep, adapters } = setup(generate);
    await handler(req());
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(BACKOFF_BASE_MS);
  });

  it('maps exhausted 429 to ResourceExhausted and 5xx to Unavailable', async () => {
    const limited = setup(vi.fn().mockRejectedValue(httpErr(429)));
    expect(await codeOf(limited.handler(req()))).toBe(Code.ResourceExhausted);
    expect(limited.sleep).toHaveBeenCalledTimes(MAX_RETRIES);
    const down = setup(vi.fn().mockRejectedValue(httpErr(500)));
    expect(await codeOf(down.handler(req()))).toBe(Code.Unavailable);
  });

  it('invalidates the cached api key on 401, refetches and retries once', async () => {
    const generate = vi.fn().mockRejectedValueOnce(httpErr(401)).mockResolvedValue(okReply);
    const { handler, store, adapters } = setup(generate);
    await handler(req());
    expect(store.invalidate).toHaveBeenCalledTimes(1);
    expect(store.invalidate).toHaveBeenCalledWith(ID, 'anthropic');
    const fetches = store.get.mock.calls.filter((c) => c[1] === 'anthropic');
    expect(fetches).toHaveLength(3);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
    const again = setup(vi.fn().mockRejectedValue(httpErr(401)));
    expect(await codeOf(again.handler(req()))).toBe(Code.Unavailable);
  });

  it('maps tools and returns tool_use blocks with stop_reason', async () => {
    const generate = vi.fn(async () => ({
      ...okReply,
      content: [{ type: 'tool_use' as const, id: 'tu1', name: 'fs_read', input: { path: '/a' } }],
      stopReason: 'tool_use',
    }));
    const { handler, lines, adapters } = setup(generate);
    const tools = [{ name: 'fs_read', description: 'd', inputSchemaJson: '{"type":"object"}' }];
    const res = await handler(req({ tools } as Partial<GenerateRequest>));
    expect(lastRequest(adapters.anthropic.generate).tools).toEqual([
      { name: 'fs_read', description: 'd', input_schema: { type: 'object' } },
    ]);
    expect(res.stopReason).toBe('tool_use');
    expect(res.text).toBe('');
    expect(res.blocks).toEqual([
      {
        block: {
          case: 'toolUse',
          value: { id: 'tu1', name: 'fs_read', inputJson: '{"path":"/a"}' },
        },
      },
    ]);
    expect(lines.join('')).not.toMatch(/\/a/);
  });

  it('maps tool_use and tool_result blocks into array content', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
    const messages = [
      {
        role: MessageRole.ASSISTANT,
        text: 'ignored',
        blocks: [
          { block: { case: 'toolUse', value: { id: 'tu1', name: 'x', inputJson: '{"a":1}' } } },
        ],
      },
      {
        role: MessageRole.USER,
        text: '',
        blocks: [
          {
            block: {
              case: 'toolResult',
              value: { toolUseId: 'tu1', content: 'ok', isError: true },
            },
          },
        ],
      },
    ];
    await handler(req({ messages } as unknown as Partial<GenerateRequest>));
    expect(lastRequest(adapters.anthropic.generate).messages).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'x', input: { a: 1 } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok', is_error: true }],
      },
    ]);
  });

  it('rejects bad tool schema, bad tool name, too many tools, bad input_json', async () => {
    const { handler } = setup(vi.fn());
    const tool = (name: string, s = '{}') => ({ name, description: '', inputSchemaJson: s });
    const many = Array.from({ length: 65 }, (_, i) => tool(`t${i}`));
    const badUse = {
      role: MessageRole.USER,
      text: '',
      blocks: [{ block: { case: 'toolUse', value: { id: 'i', name: 'n', inputJson: '{' } } }],
    };
    const cases = [
      { tools: [tool('ok', '{nope')] },
      { tools: [tool('ok', '{}')] },
      { tools: [tool('ok', '[]')] },
      { tools: [tool('bad name', '{"type":"object"}')] },
      { tools: many },
      { messages: [badUse] },
    ];
    for (const c of cases) {
      const p = handler(req(c as unknown as Partial<GenerateRequest>));
      expect(await codeOf(p)).toBe(Code.InvalidArgument);
    }
  });

  it('rejects bad ids, unspecified class and empty messages', async () => {
    const { handler } = setup(vi.fn());
    for (const bad of [
      req({ userId: 'nope' }),
      req({ agentId: '' }),
      req({ taskClass: TaskClass.UNSPECIFIED }),
      req({ messages: [] }),
    ]) {
      expect(await codeOf(handler(bad))).toBe(Code.InvalidArgument);
    }
  });
});
