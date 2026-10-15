import { Code, ConnectError } from '@connectrpc/connect';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { BACKOFF_BASE_MS, DEFAULT_MAX_TOKENS, MAX_RETRIES, createGenerate } from './generate.js';
import type { ProviderReply, ProviderRequest } from './providers/types.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const KEY = 'sk-ant-secret';

const okReply: ProviderReply = {
  content: [
    { type: 'text', text: 'Hello' },
    { type: 'text', text: ' world' },
  ],
  stopReason: 'end_turn',
  usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
};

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

function setup(generate: ReturnType<typeof vi.fn>) {
  const lines: string[] = [];
  const log = (o: object, m: string): void => void lines.push(JSON.stringify({ o, m }));
  const backend = () => ({
    vault: { getApiKey: vi.fn(async () => KEY), invalidate: vi.fn() },
    adapter: { generate },
  });
  const providers = { anthropic: backend(), openai: backend(), openrouter: backend() };
  const sleep = vi.fn(async () => undefined);
  const handler = createGenerate({
    providers,
    defaults: {
      frontier: { provider: 'anthropic', model: 'big' },
      cheap: { provider: 'openai', model: 'small' },
    },
    allowlist: new Set(['openai:gpt-5', 'openrouter:meta/llama:free']),
    sleep,
    logger: { info: log, warn: log },
  });
  return { handler, providers, vault: providers.anthropic.vault, sleep, lines };
}

const httpErr = (status: number): Error => Object.assign(new Error('x'), { status });
const lastRequest = (g: ReturnType<typeof vi.fn>): ProviderRequest =>
  (g.mock.calls[0] as unknown[])[1] as ProviderRequest;
const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;

describe('Generate', () => {
  it('succeeds, maps model and defaults max_tokens, logs no prompt/key', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, lines } = setup(generate);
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
    expect(generate).toHaveBeenCalledWith(
      KEY,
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

  it('uses the cheap default (and its provider) for TRIAGE', async () => {
    const { handler } = setup(vi.fn(async () => okReply));
    const res = await handler(req({ taskClass: TaskClass.TRIAGE }));
    expect([res.provider, res.model]).toEqual(['openai', 'small']);
  });

  it('routes allowlisted explicit models per provider', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, providers } = setup(generate);
    const a = await handler(req({ provider: 'openai', model: 'gpt-5' }));
    expect([a.provider, a.model]).toEqual(['openai', 'gpt-5']);
    const b = await handler(req({ provider: 'openrouter', model: 'meta/llama:free' }));
    expect([b.provider, b.model]).toEqual(['openrouter', 'meta/llama:free']);
    expect(providers.openrouter.vault.getApiKey).toHaveBeenCalledTimes(1);
    expect(providers.anthropic.vault.getApiKey).not.toHaveBeenCalled();
  });

  it('allows an explicit class default but denies non-allowlisted models', async () => {
    const { handler } = setup(vi.fn(async () => okReply));
    expect((await handler(req({ provider: 'anthropic', model: 'big' }))).model).toBe('big');
    const denied = handler(req({ provider: 'openai', model: 'gpt-evil' }));
    expect(await codeOf(denied)).toBe(Code.PermissionDenied);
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
    const { handler, lines } = setup(generate);
    const res = await handler(req({ context: 'private memory fact' }));
    expect(lastRequest(generate).context).toBe('private memory fact');
    expect(lastRequest(generate).prefixHash).toMatch(/^[0-9a-f]{32}$/);
    expect([res.inputTokens, res.cacheReadTokens, res.cacheWriteTokens]).toEqual([100, 60, 30]);
    const logged = lines.join('');
    expect(logged).toContain('"cacheReadTokens":60');
    expect(logged).not.toMatch(/private memory fact|sys"|secret prompt/);
  });

  it('retries 5xx then succeeds', async () => {
    const generate = vi.fn().mockRejectedValueOnce(httpErr(503)).mockResolvedValue(okReply);
    const { handler, sleep } = setup(generate);
    await handler(req());
    expect(generate).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(BACKOFF_BASE_MS);
  });

  it('maps exhausted 429 to ResourceExhausted and 5xx to Unavailable', async () => {
    const limited = setup(vi.fn().mockRejectedValue(httpErr(429)));
    expect(await codeOf(limited.handler(req()))).toBe(Code.ResourceExhausted);
    expect(limited.sleep).toHaveBeenCalledTimes(MAX_RETRIES);
    const down = setup(vi.fn().mockRejectedValue(httpErr(500)));
    expect(await codeOf(down.handler(req()))).toBe(Code.Unavailable);
  });

  it('invalidates the vault cache on 401 and retries once', async () => {
    const generate = vi.fn().mockRejectedValueOnce(httpErr(401)).mockResolvedValue(okReply);
    const { handler, vault } = setup(generate);
    await handler(req());
    expect(vault.invalidate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(2);
    const again = setup(vi.fn().mockRejectedValue(httpErr(401)));
    expect(await codeOf(again.handler(req()))).toBe(Code.Unavailable);
  });

  it('maps tools and returns tool_use blocks with stop_reason', async () => {
    const generate = vi.fn(async () => ({
      ...okReply,
      content: [{ type: 'tool_use' as const, id: 'tu1', name: 'fs_read', input: { path: '/a' } }],
      stopReason: 'tool_use',
    }));
    const { handler, lines } = setup(generate);
    const tools = [{ name: 'fs_read', description: 'd', inputSchemaJson: '{"type":"object"}' }];
    const res = await handler(req({ tools } as Partial<GenerateRequest>));
    expect(lastRequest(generate).tools).toEqual([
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
    const { handler } = setup(generate);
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
    expect(lastRequest(generate).messages).toEqual([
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
