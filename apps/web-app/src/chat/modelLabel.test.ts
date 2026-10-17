import { DEFAULT_MODEL, modelFamily, modelLabel } from './modelLabel';

describe('modelLabel', () => {
  it('returns the pinned model id', () => {
    expect(modelLabel({ model_id: 'gpt-4o' })).toBe('gpt-4o');
  });

  it('falls back to the default label when nothing is pinned', () => {
    expect(modelLabel({ model_id: null })).toBe(DEFAULT_MODEL);
  });
});

describe('modelFamily', () => {
  it.each([
    ['grok-2', 'grok'],
    ['claude-sonnet-4', 'claude'],
    ['gpt-4o', 'gpt'],
    ['gemini-1.5-pro', 'gemini'],
    ['GPT-4O', 'gpt'],
  ])('maps %s to %s', (modelId, family) => {
    expect(modelFamily({ model_id: modelId })).toBe(family);
  });

  it('treats unknown and unpinned models as local', () => {
    expect(modelFamily({ model_id: 'llama-3' })).toBe('local');
    expect(modelFamily({ model_id: null })).toBe('local');
  });
});
