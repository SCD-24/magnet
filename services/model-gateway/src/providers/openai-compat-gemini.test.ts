import { describe, expect, it, vi } from 'vitest';
import { SKIP_SIGNATURE, signatureOf, toSignatureBlock } from './gemini-signature.js';
import { buildOaiParams, createOpenAICompatAdapter, toOaiMessages } from './openai-compat.js';
import type { OaiParams, OaiReply } from './openai-compat.js';
import type { NeutralMessage, ProviderRequest } from './types.js';

const models = { list: vi.fn(async () => ({})) };

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'gemini-2.5-flash',
    system: 'sys',
    context: 'ctx',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 10,
    prefixHash: 'hash',
    taskId: 'task',
    ...over,
  };
}

const sig = (id: string, signature: string) => ({
  type: 'reasoning' as const,
  provider: 'gemini',
  text: '',
  opaque_state: JSON.stringify({ kind: 'gemini-tool-signature', id, signature }),
});

describe('buildOaiParams gemini', () => {
  it('sends only parameters the compatibility layer takes', () => {
    const p = buildOaiParams('gemini', req({ effort: 'high', model: 'gemini-2.5-pro' }));
    expect(p).toMatchObject({
      model: 'gemini-2.5-pro',
      max_tokens: 10,
      reasoning_effort: 'high',
      stream_options: { include_usage: true },
    });
    for (const key of ['session_id', 'prompt_cache_key', 'max_completion_tokens', 'reasoning']) {
      expect(p).not.toHaveProperty(key);
    }
  });

  it.each(['low', 'medium', 'high'] as const)('sends reasoning_effort %s as set', (effort) => {
    const p = buildOaiParams('gemini', req({ effort }));
    expect(p).toMatchObject({ reasoning_effort: effort });
    expect(p).not.toHaveProperty('reasoning');
  });

  it('sends no effort when none is set', () => {
    expect(buildOaiParams('gemini', req())).not.toHaveProperty('reasoning_effort');
  });

  it('never adds cache_control, whatever the model id', () => {
    const shot: NeutralMessage = { role: 'user', content: 'x' };
    const p = buildOaiParams('gemini', req({ model: 'google/gemini', messages: [shot] }));
    expect(JSON.stringify(p)).not.toContain('cache_control');
    expect(p.messages.map((m) => m.content)).toEqual(['sys', 'ctx', 'x']);
  });
});

describe('gemini thought signatures', () => {
  const assistant = (extra: NeutralMessage['content'] = []): NeutralMessage => ({
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'c1', name: 'fs', input: {} },
      { type: 'tool_use', id: 'c2', name: 'fs', input: {} },
      ...(extra as []),
    ],
  });

  it('puts a stored signature back on its own tool call', () => {
    const out = toOaiMessages([assistant([sig('c2', 'S2')] as never)], false, true);
    const calls = out[0]?.tool_calls ?? [];
    expect(calls[1]?.extra_content).toEqual({ google: { thought_signature: 'S2' } });
    expect(calls[0]?.extra_content).toEqual({ google: { thought_signature: SKIP_SIGNATURE } });
  });

  it('uses the documented placeholder only on the first call when nothing is stored', () => {
    const calls = toOaiMessages([assistant()], false, true)[0]?.tool_calls ?? [];
    expect(calls[0]?.extra_content).toEqual({ google: { thought_signature: SKIP_SIGNATURE } });
    expect(calls[1]).not.toHaveProperty('extra_content');
  });

  it('sends nothing extra for other flavours, and ignores foreign reasoning blocks', () => {
    const foreign = {
      type: 'reasoning',
      provider: 'openai',
      text: 't',
      opaque_state: '{"signature":"x"}',
    };
    const out = toOaiMessages([assistant([foreign] as never)]);
    expect(JSON.stringify(out)).not.toContain('extra_content');
    const gem = toOaiMessages([assistant([foreign] as never)], false, true)[0]?.tool_calls ?? [];
    expect(gem[0]?.extra_content).toEqual({ google: { thought_signature: SKIP_SIGNATURE } });
  });

  it('reads a signature off a reply tool call, bounded and typed', () => {
    const call = (extra_content: unknown) => ({ id: 'c', extra_content });
    expect(signatureOf(call({ google: { thought_signature: 'abc' } }))).toBe('abc');
    expect(signatureOf(call({ google: { thought_signature: '' } }))).toBeUndefined();
    expect(signatureOf(call({ google: { thought_signature: 7 } }))).toBeUndefined();
    expect(
      signatureOf(call({ google: { thought_signature: 'x'.repeat(70_000) } })),
    ).toBeUndefined();
    expect(signatureOf(call(null))).toBeUndefined();
    expect(toSignatureBlock(call(undefined))).toBeUndefined();
  });

  it('round-trips through the adapter: reply signature kept as a reasoning block', async () => {
    const reply: OaiReply = {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: 'c9',
                type: 'function',
                function: { name: 'fs', arguments: '{}' },
                extra_content: { google: { thought_signature: 'SIG' } },
              } as never,
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    };
    const stream = vi.fn<(p: OaiParams) => never>(
      () => ({ finalChatCompletion: async () => reply, on: vi.fn(), abort: vi.fn() }) as never,
    );
    const adapter = createOpenAICompatAdapterFor('gemini', stream);
    const out = await adapter.generate({ kind: 'api_key', apiKey: 'k' }, req());
    expect(out.content.map((b) => b.type)).toEqual(['tool_use', 'reasoning']);
    const block = out.content[1];
    expect(block).toMatchObject({ type: 'reasoning', text: '' });
    expect(JSON.stringify(block)).toContain('SIG');

    const again = toOaiMessages(
      [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c9', name: 'fs', input: {} },
            { ...(block as object), provider: 'gemini' } as never,
          ],
        },
      ],
      false,
      true,
    );
    expect(again[0]?.tool_calls?.[0]?.extra_content).toEqual({
      google: { thought_signature: 'SIG' },
    });
  });

  it('openai and openrouter replies never produce reasoning blocks', async () => {
    const reply: OaiReply = {
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 'c',
                type: 'function',
                function: { name: 'fs', arguments: '{}' },
                extra_content: { google: { thought_signature: 'SIG' } },
              } as never,
            ],
          },
        },
      ],
    };
    const stream = vi.fn<(p: OaiParams) => never>(
      () => ({ finalChatCompletion: async () => reply, on: vi.fn(), abort: vi.fn() }) as never,
    );
    const out = await createOpenAICompatAdapterFor('openrouter', stream).generate(
      { kind: 'api_key', apiKey: 'k' },
      req({ model: 'google/gemini' }),
    );
    expect(out.content.map((b) => b.type)).toEqual(['tool_use']);
  });
});

function createOpenAICompatAdapterFor(
  flavour: 'gemini' | 'openrouter',
  stream: (p: OaiParams) => never,
) {
  return createOpenAICompatAdapter({
    flavour,
    createClient: () => ({ chat: { completions: { stream } }, models }),
    logger: { warn: vi.fn() },
  });
}
