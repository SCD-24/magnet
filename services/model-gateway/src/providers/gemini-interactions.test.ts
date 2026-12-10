import { describe, expect, it } from 'vitest';
import { GEMINI_API_REVISION, createGeminiInteractionsAdapter } from './gemini-interactions.js';
import type { ProviderAuth } from './types.js';
import {
  BASE,
  KEY,
  auth,
  completed,
  delta,
  errOf,
  ok,
  req,
  setup,
  sse,
  start,
  stop,
  text,
} from './gemini-interactions.test.helpers.js';

describe('gemini interactions adapter: request', () => {
  it('posts to /v1beta/interactions with the key and revision in headers only', async () => {
    const { adapter, calls } = setup(() => ok(sse([...text(0, 'hello'), completed()])));
    await adapter.generate(auth, req());
    const [c] = calls;
    expect(c?.url).toBe(`${BASE}/v1beta/interactions`);
    expect(c?.init.method).toBe('POST');
    const headers = c?.init.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe(KEY);
    expect(headers['Api-Revision']).toBe(GEMINI_API_REVISION);
    expect(GEMINI_API_REVISION).toBe('2026-05-20');
    expect(c?.url).not.toContain(KEY);
    expect(JSON.stringify(c?.body)).not.toContain(KEY);
    expect(c?.body).toMatchObject({
      model: 'gemini-4-hydrogen',
      stream: true,
      store: false,
      system_instruction: 'sys',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'hi' }] }],
      generation_config: { max_output_tokens: 100 },
    });
  });

  it('refuses redirects so the key cannot follow one to another host', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    await adapter.generate(auth, req());
    expect(calls[0]?.init.redirect).toBe('error');
  });

  it('rejects a model id that is not a plain id before any request, without echoing it', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    for (const model of ['models/../x', 'a b', 'x?key=1', 'gemini/4', '', 'a'.repeat(200)]) {
      const err = await errOf(adapter.generate(auth, req({ model })));
      expect(err.status).toBe(400);
      expect(err.message).not.toContain(model === '' ? 'NEVER' : model);
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses an oauth credential', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    const oauth: ProviderAuth = { kind: 'oauth', accessToken: 'at' };
    await expect(adapter.generate(oauth, req())).rejects.toThrow('not supported');
    expect(calls).toHaveLength(0);
  });

  it('refuses a base URL that is not Gemini or loopback', () => {
    expect(() => createGeminiInteractionsAdapter({ baseUrl: 'https://evil.example.com' })).toThrow(
      'GEMINI_INTERACTIONS_BASE_URL',
    );
  });

  it('opens no request for an already-cancelled call', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    const signal = AbortSignal.abort();
    await expect(adapter.generate(auth, req({ signal }))).rejects.toBeDefined();
    expect(calls).toHaveLength(0);
  });
});

describe('gemini interactions adapter: reply', () => {
  it('folds streamed text and maps usage (thought tokens bill as output)', async () => {
    const usage = {
      total_input_tokens: 7,
      total_output_tokens: 20,
      total_thought_tokens: 22,
      total_cached_tokens: 3,
      total_tokens: 49,
    };
    const { adapter } = setup(() =>
      ok(sse([...text(0, 'Hello'), delta(0, { type: 'text', text: ' world' }), completed(usage)])),
    );
    const reply = await adapter.generate(auth, req());
    expect(reply.content).toEqual([{ type: 'text', text: 'Hello world' }]);
    expect(reply.stopReason).toBe('end_turn');
    expect(reply.usage).toEqual({
      inputTokens: 7,
      outputTokens: 42,
      cacheReadTokens: 3,
      cacheWriteTokens: 0,
    });
  });

  it('parses events split across arbitrary chunk boundaries', async () => {
    const whole = sse([...text(0, 'ab'), completed({ total_input_tokens: 1 })]);
    const chunks = whole.match(/[\s\S]{1,7}/g) ?? [];
    const { adapter } = setup(() => ok(chunks));
    const reply = await adapter.generate(auth, req());
    expect(reply.content).toEqual([{ type: 'text', text: 'ab' }]);
    expect(reply.usage.inputTokens).toBe(1);
  });

  it('folds a function call from streamed argument deltas into tool_use', async () => {
    const events = [
      start(0, { type: 'function_call', id: 'call-1', name: 'get_weather', arguments: {} }),
      delta(0, { type: 'arguments_delta', arguments: '{"location":' }),
      delta(0, { type: 'arguments_delta', arguments: '"Berlin"}' }),
      stop(0),
      completed({ total_input_tokens: 5, total_output_tokens: 2 }, 'requires_action'),
    ];
    const { adapter } = setup(() => ok(sse(events)));
    const tool = {
      name: 'get_weather',
      description: 'd',
      input_schema: { type: 'object' as const },
    };
    const reply = await adapter.generate(auth, req({ tools: [tool] }));
    expect(reply.content).toEqual([
      { type: 'tool_use', id: 'call-1', name: 'get_weather', input: { location: 'Berlin' } },
    ]);
    expect(reply.stopReason).toBe('tool_use');
  });

  it('uses the arguments of the step start when no deltas follow, and warns on bad JSON', async () => {
    const first = [
      start(0, { type: 'function_call', id: 'a', name: 'f', arguments: { x: 1 } }),
      stop(0),
      completed(),
    ];
    const { adapter } = setup(() => ok(sse(first)));
    const reply = await adapter.generate(auth, req());
    expect(reply.content).toEqual([{ type: 'tool_use', id: 'a', name: 'f', input: { x: 1 } }]);

    const bad = [
      start(0, { type: 'function_call', id: 'b', name: 'f', arguments: {} }),
      delta(0, { type: 'arguments_delta', arguments: '{"secret": ' }),
      completed(),
    ];
    const second = setup(() => ok(sse(bad)));
    const r2 = await second.adapter.generate(auth, req());
    expect(r2.content).toEqual([{ type: 'tool_use', id: 'b', name: 'f', input: {} }]);
    expect(second.warn).toHaveBeenCalledWith({ tool: 'f' }, 'unparseable tool call arguments');
    expect(JSON.stringify(second.warn.mock.calls)).not.toContain('secret');
  });

  it('keeps steps in index order and maps incomplete to max_tokens', async () => {
    const events = [...text(1, 'B'), ...text(0, 'A'), completed({}, 'incomplete')];
    const { adapter } = setup(() => ok(sse(events)));
    const reply = await adapter.generate(auth, req());
    expect(reply.content).toEqual([
      { type: 'text', text: 'A' },
      { type: 'text', text: 'B' },
    ]);
    expect(reply.stopReason).toBe('max_tokens');
  });
});

describe('gemini interactions adapter: thought signatures', () => {
  const toolStep = start(1, { type: 'function_call', id: 'c1', name: 'f', arguments: { a: 1 } });

  it('returns a thought signature as a reasoning block', async () => {
    const events = [
      start(0, { type: 'thought' }),
      delta(0, { type: 'thought_signature', signature: 'sig-abc' }),
      stop(0),
      toolStep,
      stop(1),
      completed({}, 'requires_action'),
    ];
    const { adapter } = setup(() => ok(sse(events)));
    const reply = await adapter.generate(auth, req());
    const [reasoning, tool] = reply.content;
    expect(reasoning).toEqual({
      type: 'reasoning',
      text: '',
      opaque_state: JSON.stringify({ kind: 'gemini-interactions-thought', signature: 'sig-abc' }),
    });
    expect(tool).toMatchObject({ type: 'tool_use', id: 'c1' });
  });

  it('sends the signature back unchanged, in order, with the tool result', async () => {
    const { adapter, calls } = setup(() => ok(sse([...text(0, 'done'), completed()])));
    const state = JSON.stringify({ kind: 'gemini-interactions-thought', signature: 'sig-abc' });
    await adapter.generate(
      auth,
      req({
        messages: [
          { role: 'user', content: 'weather?' },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', provider: 'gemini', text: '', opaque_state: state },
              { type: 'tool_use', id: 'c1', name: 'get_weather', input: { q: 'x' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'c1', content: 'sunny', is_error: false },
            ],
          },
        ],
      }),
    );
    expect(calls[0]?.body.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'weather?' }] },
      { type: 'thought', signature: 'sig-abc' },
      { type: 'function_call', id: 'c1', name: 'get_weather', arguments: { q: 'x' } },
      {
        type: 'function_result',
        call_id: 'c1',
        name: 'get_weather',
        result: [{ type: 'text', text: 'sunny' }],
      },
    ]);
  });

  it('drops reasoning state it did not write and flags an error result', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    await adapter.generate(
      auth,
      req({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', provider: 'gemini', text: '', opaque_state: 'not json' },
              { type: 'reasoning', provider: 'gemini', text: '', opaque_state: '{"id":"rs_1"}' },
              {
                type: 'reasoning',
                provider: 'gemini',
                text: '',
                opaque_state: '{"kind":"gemini-tool-signature","id":"c","signature":"s"}',
              },
              { type: 'tool_use', id: 'c', name: 'f', input: {} },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'c', content: 'boom', is_error: true }],
          },
        ],
      }),
    );
    expect(calls[0]?.body.input).toEqual([
      { type: 'function_call', id: 'c', name: 'f', arguments: {} },
      {
        type: 'function_result',
        call_id: 'c',
        name: 'f',
        is_error: true,
        result: [{ type: 'text', text: 'boom' }],
      },
    ]);
  });
});

describe('gemini interactions adapter: effort and tools in the request', () => {
  const tool = {
    name: 'get_weather',
    description: 'Weather',
    input_schema: { type: 'object' as const, properties: { q: { type: 'string' } } },
  };

  it('sends tools as function declarations and no tools when none are set', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    await adapter.generate(auth, req({ tools: [tool] }));
    await adapter.generate(auth, req());
    expect(calls[0]?.body.tools).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Weather',
        parameters: tool.input_schema,
      },
    ]);
    expect(calls[1]?.body).not.toHaveProperty('tools');
  });

  it.each([
    ['gemini-4-carbon', 'low', 'low'],
    ['gemini-4-carbon', 'medium', 'medium'],
    ['gemini-4-carbon', 'high', 'high'],
    ['gemini-4-hydrogen', 'high', 'high'],
    ['gemini-3.5-flash-lite', 'low', 'low'],
    ['gemini-3.5-flash-lite', 'high', 'high'],
  ] as const)('maps effort for %s: %s -> thinking_level %s', async (model, effort, level) => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    await adapter.generate(auth, req({ model, effort }));
    expect(calls[0]?.body.generation_config).toEqual({
      max_output_tokens: 100,
      thinking_level: level,
    });
  });

  it('sends no thinking_level without an effort or for an unknown model', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    await adapter.generate(auth, req());
    await adapter.generate(auth, req({ model: 'gemini-9-unknown', effort: 'high' }));
    expect(calls[0]?.body.generation_config).toEqual({ max_output_tokens: 100 });
    expect(calls[1]?.body.generation_config).toEqual({ max_output_tokens: 100 });
  });

  it('sends a png tool-result image and replaces an unsupported type with text', async () => {
    const { adapter, calls } = setup(() => ok(sse([completed()])));
    const png = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png', data: 'AAA' },
    };
    const gif = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/gif', data: 'BBB' },
    };
    await adapter.generate(
      auth,
      req({
        supportsImages: true,
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'f', input: {} }] },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'c', content: [png, gif], is_error: false },
            ],
          },
        ],
      }),
    );
    const input = calls[0]?.body.input as { result?: unknown }[];
    expect(input[1]?.result).toEqual([
      { type: 'image', mime_type: 'image/png', data: 'AAA' },
      { type: 'text', text: '[Image omitted: image type not supported.]' },
    ]);
  });
});
