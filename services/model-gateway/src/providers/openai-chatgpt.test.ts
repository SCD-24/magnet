import { describe, expect, it, vi } from 'vitest';
import { buildResponsesBody, createChatgptAdapter } from './openai-chatgpt.js';
import { IMAGE_OMITTED_TEXT, MAX_IMAGE_BASE64_CHARS } from './types.js';
import type { NeutralMessage, ProviderAuth, ProviderRequest } from './types.js';

const auth: ProviderAuth = { kind: 'oauth', accessToken: 'at', accountId: 'acct' };

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'gpt-5',
    system: 'sys',
    context: 'ctx',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 't', description: 'd', input_schema: { type: 'object' } }],
    maxTokens: 10,
    prefixHash: 'hash',
    taskId: '',
    ...over,
  };
}

const sse = (...events: object[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

function setup(body: string, status = 200) {
  const fetchMock = vi.fn(async () => new Response(body, { status }));
  const warn = vi.fn();
  const adapter = createChatgptAdapter({
    baseUrl: 'https://chatgpt.test/backend-api/',
    fetch: fetchMock as unknown as typeof fetch,
    logger: { warn },
  });
  return { adapter, fetchMock, warn };
}

describe('buildResponsesBody tool_result images', () => {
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
  const omitted = [
    { type: 'function_call_output', call_id: 'c1', output: `shot\n${IMAGE_OMITTED_TEXT}` },
  ];

  it('emits the tool output then the image as a user input_image item', () => {
    expect(buildResponsesBody(req({ messages: shot('AAAA'), supportsImages: true })).input).toEqual(
      [
        { type: 'function_call_output', call_id: 'c1', output: 'shot' },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Image returned by tool call c1:' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          ],
        },
      ],
    );
  });

  it('treats an unset supportsImages as text-only (fail closed)', () => {
    expect(buildResponsesBody(req({ messages: shot('AAAA') })).input).toEqual(omitted);
  });

  it('falls back to the text placeholder for non-vision models', () => {
    const body = buildResponsesBody(req({ messages: shot('AAAA'), supportsImages: false }));
    expect(body.input).toEqual(omitted);
  });

  it('falls back to the placeholder when over the cap', () => {
    const big = shot('A'.repeat(MAX_IMAGE_BASE64_CHARS + 1));
    expect(buildResponsesBody(req({ messages: big, supportsImages: true })).input).toEqual(omitted);
  });
});

describe('buildResponsesBody user block order', () => {
  const text = (t: string) => ({ type: 'text' as const, text: t });
  const result = (id: string) => ({
    type: 'tool_result' as const,
    tool_use_id: id,
    content: `r${id}`,
    is_error: false,
  });
  const input = (content: NeutralMessage['content']) =>
    buildResponsesBody(req({ messages: [{ role: 'user', content }] })).input;
  const userText = (t: string) => ({
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: t }],
  });
  const output = (id: string) => ({ type: 'function_call_output', call_id: id, output: `r${id}` });

  it('sends text that follows tool results after their outputs', () => {
    expect(input([result('a'), result('b'), text('rounds '), text('left')])).toEqual([
      output('a'),
      output('b'),
      userText('rounds left'),
    ]);
  });

  it('keeps text only, results only, and text before results unchanged', () => {
    expect(input([text('x'), text('y')])).toEqual([userText('xy')]);
    expect(input([result('a'), result('b')])).toEqual([output('a'), output('b')]);
    expect(input([text('x'), text('y'), result('a')])).toEqual([userText('xy'), output('a')]);
  });
});

describe('chatgpt adapter', () => {
  it('refuses redirects on generate and verify (bearer and account id must not follow one)', async () => {
    const { adapter, fetchMock } = setup(sse({ type: 'response.completed', response: {} }));
    await adapter.generate(auth, req());
    await adapter.verify(auth);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const [, init] = call as unknown as [string, RequestInit];
      expect(init.redirect).toBe('error');
    }
  });

  it('posts a streamed stateless request with bearer and account headers', async () => {
    const { adapter, fetchMock } = setup(sse({ type: 'response.completed', response: {} }));
    await adapter.generate(auth, req());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://chatgpt.test/backend-api/codex/responses');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer at',
      'chatgpt-account-id': 'acct',
    });
    expect(JSON.parse(init.body as string)).toMatchObject({
      stream: true,
      store: false,
      instructions: 'sys\n\nctx',
      prompt_cache_key: 'hash',
    });
  });

  it('maps text and usage', async () => {
    const { adapter } = setup(
      sse(
        { type: 'response.output_text.delta', delta: 'he' },
        {
          type: 'response.output_item.done',
          item: { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
        },
        {
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 9,
              output_tokens: 3,
              input_tokens_details: { cached_tokens: 4 },
            },
          },
        },
      ),
    );
    const out = await adapter.generate(auth, req());
    expect(out.content).toEqual([{ type: 'text', text: 'hello' }]);
    expect(out.stopReason).toBe('end_turn');
    expect(out.usage).toEqual({
      inputTokens: 9,
      outputTokens: 3,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
    });
  });

  it('maps function calls to tool_use blocks', async () => {
    const { adapter } = setup(
      sse({
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'c1', name: 'fs', arguments: '{"p":1}' },
      }),
    );
    const out = await adapter.generate(auth, req());
    expect(out.content).toEqual([{ type: 'tool_use', id: 'c1', name: 'fs', input: { p: 1 } }]);
    expect(out.stopReason).toBe('tool_use');
  });

  it('translates tool history into function_call items', () => {
    const body = buildResponsesBody(
      req({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'n', input: {} }] },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'c', content: 'r', is_error: true }],
          },
        ],
      }),
    );
    expect(body.input).toEqual([
      { type: 'function_call', call_id: 'c', name: 'n', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output: 'Error: r' },
    ]);
  });

  it('sends reasoning.effort and asks for encrypted reasoning only when effort is set', () => {
    expect(buildResponsesBody(req({ effort: 'medium' }))).toMatchObject({
      reasoning: { effort: 'medium' },
      include: ['reasoning.encrypted_content'],
    });
    const plain = buildResponsesBody(req());
    expect(Object.keys(plain).sort()).toEqual(
      ['input', 'instructions', 'model', 'prompt_cache_key', 'store', 'stream', 'tools'].sort(),
    );
  });

  it('keeps an encrypted reasoning item as a reasoning block; drops one without state', async () => {
    const { adapter } = setup(
      sse(
        {
          type: 'response.output_item.done',
          item: {
            type: 'reasoning',
            id: 'rs_1',
            summary: [
              { type: 'summary_text', text: 'a' },
              { type: 'summary_text', text: 'b' },
            ],
            encrypted_content: 'ENC',
          },
        },
        { type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_2', summary: [] } },
        {
          type: 'response.output_item.done',
          item: { type: 'function_call', call_id: 'c1', name: 'fs', arguments: '{}' },
        },
      ),
    );
    const out = await adapter.generate(auth, req({ effort: 'high' }));
    expect(out.content).toEqual([
      {
        type: 'reasoning',
        text: 'a\nb',
        opaque_state: JSON.stringify({ id: 'rs_1', encrypted_content: 'ENC', summary: ['a', 'b'] }),
      },
      { type: 'tool_use', id: 'c1', name: 'fs', input: {} },
    ]);
    expect(out.stopReason).toBe('tool_use');
  });

  it('sends reasoning back unchanged before the message and calls it produced', () => {
    const opaque_state = JSON.stringify({ id: 'rs_1', encrypted_content: 'ENC', summary: ['a'] });
    const body = buildResponsesBody(
      req({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'let me look' },
              { type: 'reasoning', provider: 'openai', text: 'a', opaque_state },
              { type: 'reasoning', provider: 'openai', text: 'x', opaque_state: 'bad' },
              { type: 'tool_use', id: 'c', name: 'n', input: {} },
            ],
          },
        ],
      }),
    );
    expect(body.input).toEqual([
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'a' }],
        encrypted_content: 'ENC',
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'let me look' }],
      },
      { type: 'function_call', call_id: 'c', name: 'n', arguments: '{}' },
    ]);
  });

  it.each([401, 429, 503])('maps HTTP %i to an error with status', async (status) => {
    const { adapter } = setup('nope', status);
    await expect(adapter.generate(auth, req())).rejects.toMatchObject({ status });
    await expect(adapter.verify(auth)).rejects.toMatchObject({ status });
  });

  it('throws on response.failed and rejects api_key auth', async () => {
    const { adapter } = setup(
      sse({ type: 'response.failed', response: { error: { message: 'x' } } }),
    );
    await expect(adapter.generate(auth, req())).rejects.toThrow('chatgpt response failed');
    await expect(adapter.generate({ kind: 'api_key', apiKey: 'k' }, req())).rejects.toThrow();
  });

  it('aborts a stalled SSE stream after idleTimeoutMs and rejects oversize streams with 502', async () => {
    const stalled = new Response(
      new ReadableStream({
        start() {
          /* never enqueues */
        },
      }),
      { status: 200 },
    );
    const slow = createChatgptAdapter({
      baseUrl: 'https://chatgpt.test',
      fetch: () => Promise.resolve(stalled),
      logger: { warn: vi.fn() },
      idleTimeoutMs: 25,
    });
    await expect(slow.generate(auth, req())).rejects.toThrow(/stalled|idle/i);

    const huge = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(256));
          c.close();
        },
      }),
      { status: 200 },
    );
    const capped = createChatgptAdapter({
      baseUrl: 'https://chatgpt.test',
      fetch: () => Promise.resolve(huge),
      logger: { warn: vi.fn() },
      maxResponseBytes: 64,
    });
    await expect(capped.generate(auth, req())).rejects.toMatchObject({ status: 502 });
  });
});
