import { describe, expect, it } from 'vitest';
import {
  anthropicEffortMode,
  openaiSupportsEffort,
  staticContextLength,
} from './model-capabilities.js';

describe('anthropicEffortMode', () => {
  it.each([
    ['claude-opus-5-5', 'effort'],
    ['claude-sonnet-5', 'effort'],
    ['claude-haiku-5-5', 'effort'],
    ['claude-fable-5-2', 'effort'],
    ['claude-mythos-preview', 'effort'],
    ['claude-opus-4-6', 'effort'],
    ['claude-opus-4-7', 'effort'],
    ['claude-opus-4-8', 'effort'],
    ['claude-sonnet-4-6', 'effort'],
    ['claude-opus-4-5-20251101', 'effort'],
    ['claude-sonnet-4-5-20250929', 'budget'],
    ['claude-haiku-4-5', 'budget'],
    ['claude-opus-4-1-20250805', 'budget'],
    ['claude-sonnet-4-20250514', 'budget'],
    ['claude-3-7-sonnet-20250219', 'budget'],
    ['claude-3-5-haiku-20241022', undefined],
    ['big', undefined],
  ])('%s -> %s', (model, mode) => {
    expect(anthropicEffortMode(model)).toBe(mode);
  });
});

describe('openaiSupportsEffort', () => {
  it.each([
    ['gpt-5', true],
    ['gpt-5-mini', true],
    ['gpt-5.5', true],
    ['gpt-6.2-astra', true],
    ['o3', true],
    ['o4-mini-2025-04-16', true],
    ['o1', true],
    ['o1-mini', false],
    ['gpt-5-chat-latest', false],
    ['gpt-5-pro', false],
    ['gpt-4o', false],
    ['gpt-4.1', false],
    ['gpt-50', false],
  ])('%s -> %s', (model, ok) => {
    expect(openaiSupportsEffort(model)).toBe(ok);
  });
});

describe('staticContextLength', () => {
  it.each([
    ['anthropic', 'claude-opus-5-5', 1_000_000],
    ['anthropic', 'claude-sonnet-4-6', 1_000_000],
    ['anthropic', 'claude-haiku-4-5-20251001', 200_000],
    ['anthropic', 'claude-3-5-haiku-20241022', undefined],
    ['openai', 'gpt-5', 400_000],
    ['openai', 'gpt-5-2025-08-07', 400_000],
    ['openai', 'gpt-5.5', 1_050_000],
    ['openai', 'gpt-6.1-terra', 1_050_000],
    ['openai', 'gpt-4.1', 1_047_576],
    ['openai', 'gpt-4o', 128_000],
    ['openai', 'o3', 200_000],
    ['openai', 'gpt-5-mini', undefined],
    ['openrouter', 'openai/gpt-5', undefined],
  ] as const)('%s %s -> %s', (provider, model, tokens) => {
    expect(staticContextLength(provider, model)).toBe(tokens);
  });
});
