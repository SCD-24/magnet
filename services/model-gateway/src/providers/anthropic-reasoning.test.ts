import { describe, expect, it } from 'vitest';
import { buildAnthropicParams } from './anthropic.js';
import type { AnthropicParams } from './anthropic.js';
import type { ProviderRequest } from './types.js';

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'm',
    system: 'sys',
    context: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 10,
    prefixHash: 'h',
    taskId: '',
    ...over,
  };
}

describe('buildAnthropicParams effort', () => {
  const effortKeys = (p: AnthropicParams) => [p.max_tokens, p.output_config, p.thinking];

  it('sends output_config.effort on an effort model, max_tokens unchanged', () => {
    const p = buildAnthropicParams(req({ model: 'claude-opus-5-5', effort: 'high' }), '5m');
    expect(effortKeys(p)).toEqual([10, { effort: 'high' }, undefined]);
  });

  it.each([
    ['low', 2048, 2058],
    ['medium', 8192, 8202],
    ['high', 24576, 24586],
  ] as const)('budget model, %s: thinking budget %i, max_tokens raised to %i', (e, b, max) => {
    const p = buildAnthropicParams(req({ model: 'claude-haiku-4-5', effort: e }), '5m');
    expect(effortKeys(p)).toEqual([max, undefined, { type: 'enabled', budget_tokens: b }]);
  });

  it('turns the budget off when the last tool turn goes without its thinking block', () => {
    const use = { type: 'tool_use' as const, id: 'u', name: 't', input: {} };
    const result = {
      type: 'tool_result' as const,
      tool_use_id: 'u',
      content: 'ok',
      is_error: false,
    };
    const thinking = {
      type: 'reasoning' as const,
      provider: 'anthropic',
      text: 't',
      opaque_state: '{"signature":"s"}',
    };
    const loop = (assistant: (typeof use | typeof thinking)[]) =>
      req({
        model: 'claude-haiku-4-5',
        effort: 'low',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: assistant },
          { role: 'user', content: [result] },
        ],
      });
    expect(buildAnthropicParams(loop([use]), '5m')).not.toHaveProperty('thinking');
    expect(buildAnthropicParams(loop([thinking, use]), '5m').thinking).toEqual({
      type: 'enabled',
      budget_tokens: 2048,
    });
  });

  it('keeps a max_tokens that already exceeds the budget', () => {
    const r = req({ model: 'claude-sonnet-4-5', effort: 'low', maxTokens: 64000 });
    expect(buildAnthropicParams(r, '5m').max_tokens).toBe(64000);
  });

  it('is identical to no effort for an unset effort or a model without effort control', () => {
    const plain = buildAnthropicParams(req({ model: 'claude-opus-5-5' }), '5m');
    expect(plain).not.toHaveProperty('output_config');
    expect(plain).not.toHaveProperty('thinking');
    const older = req({ model: 'claude-3-5-haiku-20241022' });
    expect(buildAnthropicParams({ ...older, effort: 'high' }, '5m')).toEqual(
      buildAnthropicParams(older, '5m'),
    );
  });

  it('caps budget-mode max_tokens and budget_tokens at modelMax so Anthropic never 400s', () => {
    const p = buildAnthropicParams(
      req({
        model: 'claude-sonnet-4-5-20250929',
        maxTokens: 16_384,
        modelMax: 16_384,
        effort: 'high',
      }),
      '5m',
    );
    expect(p.max_tokens).toBe(16_384);
    expect(p.thinking).toEqual({ type: 'enabled', budget_tokens: 16_383 });
  });
});

describe('buildAnthropicParams reasoning round-trip', () => {
  const reasoning = (opaque_state: string, text = 't') =>
    ({ type: 'reasoning', provider: 'anthropic', text, opaque_state }) as const;

  it('sends reasoning back as the thinking blocks it came from, in order', () => {
    const p = buildAnthropicParams(
      req({
        messages: [
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            content: [
              reasoning('{"signature":"sig"}', 'hmm'),
              reasoning('{"data":"enc"}', ''),
              reasoning('not json'),
              { type: 'tool_use', id: 'i', name: 'n', input: {} },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'i', content: 'r', is_error: false }],
          },
        ],
      }),
      '5m',
    );
    expect(p.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'hmm', signature: 'sig' },
      { type: 'redacted_thinking', data: 'enc' },
      { type: 'tool_use', id: 'i', name: 'n', input: {} },
    ]);
  });

  it('puts no cache_control on a trailing thinking block', () => {
    const last = { role: 'assistant' as const, content: [reasoning('{"signature":"s"}')] };
    const p = buildAnthropicParams(req({ messages: [{ role: 'user', content: 'q' }, last] }), '5m');
    expect(p.messages[1]?.content).toEqual([{ type: 'thinking', thinking: 't', signature: 's' }]);
  });
});
