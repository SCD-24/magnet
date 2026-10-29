import { describe, expect, it, vi } from 'vitest';
import { buildOaiParams, createOpenAICompatAdapter, toOaiMessages } from './openai-compat.js';
import type { OaiParams, OaiReply } from './openai-compat.js';
import { StreamStalledError } from './stream-idle.js';
import { IMAGE_OMITTED_TEXT, MAX_IMAGE_BASE64_CHARS } from './types.js';
import type { NeutralMessage, ProviderAuth, ProviderRequest } from './types.js';

const auth: ProviderAuth = { kind: 'api_key', apiKey: 'k' };
const models = { list: vi.fn(async () => ({})) };

const tool = { name: 't', description: 'd', input_schema: { type: 'object' as const } };

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'gpt-5',
    system: 'sys',
    context: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 10,
    prefixHash: 'hash',
    taskId: '',
    ...over,
  };
}

function run(reply: OaiReply, flavour: 'openai' | 'openrouter' = 'openai') {
  const warn = vi.fn();
  const stream = vi.fn<
    (p: OaiParams) => {
      finalChatCompletion: () => Promise<OaiReply>;
      on: () => void;
      abort: () => void;
    }
  >(() => ({ finalChatCompletion: async () => reply, on: vi.fn(), abort: vi.fn() }));
  const adapter = createOpenAICompatAdapter({
    flavour,
    createClient: () => ({ chat: { completions: { stream } }, models }),
    logger: { warn },
  });
  return { adapter, warn, stream };
}

describe('toOaiMessages', () => {
  it('translates tool_use and tool_result blocks', () => {
    const out = toOaiMessages([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'calling' },
          { type: 'tool_use', id: 'c1', name: 'fs', input: { p: 1 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: 'bad', is_error: true },
          { type: 'tool_result', tool_use_id: 'c2', content: 'fine', is_error: false },
          { type: 'text', text: 'then' },
        ],
      },
    ]);
    expect(out).toEqual([
      {
        role: 'assistant',
        content: 'calling',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'fs', arguments: '{"p":1}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'Error: bad' },
      { role: 'tool', tool_call_id: 'c2', content: 'fine' },
      { role: 'user', content: 'then' },
    ]);
  });

  it('uses null content for tool-only assistant turns', () => {
    const out = toOaiMessages([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'n', input: {} }] },
    ]);
    expect(out[0]?.content).toBeNull();
  });
});

describe('toOaiMessages tool_result images', () => {
  const shot = (data: string): NeutralMessage[] => [
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          content: [
            { type: 'text', text: 'shot' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
          ],
          is_error: false,
        },
      ],
    },
  ];
  const omitted = [{ role: 'tool', tool_call_id: 'c1', content: `shot\n${IMAGE_OMITTED_TEXT}` }];

  it('sends the tool text, then the image as a following user image_url part', () => {
    expect(toOaiMessages(shot('AAAA'), true)).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: 'shot' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Image returned by tool call c1:' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ]);
  });

  it('treats an unset supportsImages as text-only (fail closed)', () => {
    expect(toOaiMessages(shot('AAAA'))).toEqual(omitted);
    const p = buildOaiParams('openai', req({ messages: shot('AAAA') }));
    expect(p.messages.slice(1)).toEqual(omitted);
  });

  it('falls back to the text placeholder for non-vision models', () => {
    expect(toOaiMessages(shot('AAAA'), false)).toEqual(omitted);
  });

  it('falls back to the placeholder when over the cap', () => {
    expect(toOaiMessages(shot('A'.repeat(MAX_IMAGE_BASE64_CHARS + 1)), true)).toEqual(omitted);
  });

  it('buildOaiParams honours req.supportsImages', () => {
    const p = buildOaiParams('openai', req({ messages: shot('AAAA'), supportsImages: false }));
    expect(p.messages.slice(1)).toEqual(omitted);
  });
});

describe('buildOaiParams', () => {
  it('openai: system + context messages, cache key, max_completion_tokens, tools', () => {
    const p = buildOaiParams('openai', req({ context: 'ctx', tools: [tool] }));
    expect(p.messages.map((m) => [m.role, m.content])).toEqual([
      ['system', 'sys'],
      ['system', 'ctx'],
      ['user', 'hi'],
    ]);
    expect(p).toMatchObject({
      max_completion_tokens: 10,
      prompt_cache_key: 'hash',
      stream_options: { include_usage: true },
    });
    expect(p).not.toHaveProperty('stream');
    expect(p).not.toHaveProperty('max_tokens');
    expect(p.tools).toEqual([
      {
        type: 'function',
        function: { name: 't', description: 'd', parameters: tool.input_schema },
      },
    ]);
  });

  it('openrouter: max_tokens and session_id fall back to prefixHash', () => {
    const p = buildOaiParams('openrouter', req({ model: 'meta/llama' }));
    expect(p).toMatchObject({
      max_tokens: 10,
      session_id: 'hash',
      stream_options: { include_usage: true },
    });
    expect(buildOaiParams('openrouter', req({ taskId: 'T' }))).toMatchObject({ session_id: 'T' });
    expect(p.messages[0]?.content).toBe('sys');
  });

  it('openrouter anthropic/ and google/ get explicit cache_control, context excluded', () => {
    for (const model of ['anthropic/claude', 'google/gemini']) {
      const p = buildOaiParams('openrouter', req({ model, context: 'ctx' }));
      expect(p.messages[0]?.content).toEqual([
        { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
      ]);
      expect(p.messages[1]?.content).toBe('ctx');
      expect(p.messages[2]?.content).toEqual([
        { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } },
      ]);
    }
  });
});

describe('adapter reply mapping', () => {
  it('maps text, tool calls, finish_reason and usage', async () => {
    const { adapter } = run({
      choices: [
        {
          message: {
            content: 'hey',
            tool_calls: [
              { id: 'c', type: 'function', function: { name: 'n', arguments: '{"a":1}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 64, cache_write_tokens: 8 },
      },
    });
    const out = await adapter.generate(auth, req());
    expect(out.content).toEqual([
      { type: 'text', text: 'hey' },
      { type: 'tool_use', id: 'c', name: 'n', input: { a: 1 } },
    ]);
    expect(out.stopReason).toBe('tool_use');
    expect(out.usage).toEqual({
      inputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 64,
      cacheWriteTokens: 8,
    });
  });

  it('maps stop and length, defaults missing usage to 0', async () => {
    for (const [raw, mapped] of [
      ['stop', 'end_turn'],
      ['length', 'max_tokens'],
      ['weird', 'weird'],
    ] as const) {
      const { adapter } = run({ choices: [{ message: { content: 'x' }, finish_reason: raw }] });
      const out = await adapter.generate(auth, req());
      expect(out.stopReason).toBe(mapped);
      expect(out.usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
    }
  });

  it('uses {} and warns without argument text for unparseable arguments', async () => {
    const secret = 'SECRET-ARGS{';
    const { adapter, warn } = run({
      choices: [
        {
          message: {
            tool_calls: [{ id: 'c', type: 'function', function: { name: 'n', arguments: secret } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });
    const out = await adapter.generate(auth, req());
    expect(out.content).toEqual([{ type: 'tool_use', id: 'c', name: 'n', input: {} }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
  });

  it('keeps SDK error status', async () => {
    const err = Object.assign(new Error('x'), { status: 429 });
    const adapter = createOpenAICompatAdapter({
      flavour: 'openai',
      createClient: () => ({
        chat: {
          completions: {
            stream: () => ({
              finalChatCompletion: () => Promise.reject(err),
              on: vi.fn(),
              abort: vi.fn(),
            }),
          },
        },
        models,
      }),
      logger: { warn: vi.fn() },
    });
    await expect(adapter.generate(auth, req())).rejects.toMatchObject({ status: 429 });
  });

  it('aborts a stalled stream and fails with StreamStalledError', async () => {
    vi.useFakeTimers();
    const abort = vi.fn();
    let rejectFinal: (e: unknown) => void = () => undefined;
    const final = new Promise<OaiReply>((_, rej) => {
      rejectFinal = rej;
    });
    abort.mockImplementation(() => rejectFinal(new Error('aborted')));
    const adapter = createOpenAICompatAdapter({
      flavour: 'openai',
      createClient: () => ({
        chat: {
          completions: {
            stream: () => ({ finalChatCompletion: () => final, on: vi.fn(), abort }),
          },
        },
        models,
      }),
      logger: { warn: vi.fn() },
      idleTimeoutMs: 100,
    });
    const result = expect(adapter.generate(auth, req())).rejects.toBeInstanceOf(StreamStalledError);
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(abort).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('rejects oauth auth and verifies via models.list', async () => {
    const { adapter } = run({ choices: [] });
    await expect(adapter.generate({ kind: 'oauth', accessToken: 't' }, req())).rejects.toThrow();
    await expect(adapter.verify({ kind: 'oauth', accessToken: 't' })).rejects.toThrow();
    await expect(adapter.verify(auth)).resolves.toBeUndefined();
  });
});
