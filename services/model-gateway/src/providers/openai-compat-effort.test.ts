import { describe, expect, it } from 'vitest';
import { buildOaiParams, toOaiMessages } from './openai-compat.js';
import type { NeutralMessage, ProviderRequest } from './types.js';

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'gpt-5',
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

describe('buildOaiParams effort', () => {
  it('openai (and OpenAI-compatible bases): reasoning_effort only when set', () => {
    expect(buildOaiParams('openai', req({ effort: 'low' }))).toMatchObject({
      reasoning_effort: 'low',
    });
    expect(buildOaiParams('openai', req({ effort: 'low' }))).not.toHaveProperty('reasoning');
    expect(buildOaiParams('openai', req())).not.toHaveProperty('reasoning_effort');
  });

  it('openrouter: reasoning.effort only when set', () => {
    const r = req({ model: 'openai/o3' });
    expect(buildOaiParams('openrouter', { ...r, effort: 'high' })).toMatchObject({
      reasoning: { effort: 'high' },
    });
    expect(buildOaiParams('openrouter', r)).not.toHaveProperty('reasoning');
    expect(buildOaiParams('openrouter', r)).not.toHaveProperty('reasoning_effort');
  });

  it('never sends reasoning blocks on (no Chat Completions round-trip)', () => {
    const reasoning = {
      type: 'reasoning',
      provider: 'openai',
      text: 'r',
      opaque_state: 's',
    } as const;
    const messages: NeutralMessage[] = [
      { role: 'assistant', content: [reasoning, { type: 'text', text: 'a' }] },
    ];
    expect(toOaiMessages(messages)).toEqual([{ role: 'assistant', content: 'a' }]);
  });
});
