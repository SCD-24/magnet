import { describe, expect, it } from 'vitest';
import { supportsImageInput } from './image-support.js';

describe('supportsImageInput', () => {
  it.each([
    ['anthropic', 'claude-sonnet-4-5'],
    ['openai', 'gpt-4o'],
    ['openai', 'gpt-4o-mini'],
    ['openai', 'gpt-4.1'],
    ['openai', 'gpt-5'],
    ['openai', 'gpt-5-codex'],
    ['openai', 'o3'],
    ['openai', 'o4-mini'],
    ['gemini', 'gemini-2.5-flash'],
    ['openrouter', 'anthropic/claude-3.5-sonnet'],
    ['openrouter', 'openai/gpt-4o'],
  ] as const)('%s:%s accepts images', (provider, model) => {
    expect(supportsImageInput(provider, model)).toBe(true);
  });

  it.each([
    ['openai', 'gpt-3.5-turbo'],
    ['openai', 'gpt-4'],
    ['openai', 'o1-mini'],
    ['openai', 'my-vllm-model'],
    ['gemini', 'gemma-3-27b-it'],
    ['openrouter', 'meta/llama:free'],
    ['openrouter', 'deepseek/deepseek-chat'],
    ['openrouter', 'gpt-4o'],
    ['anthropic', 'big-unknown'],
  ] as const)('%s:%s fails closed to text-only', (provider, model) => {
    expect(supportsImageInput(provider, model)).toBe(false);
  });
});
