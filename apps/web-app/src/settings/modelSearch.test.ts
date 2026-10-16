import { MAX_RESULTS, capResults, filterModels, groupByProvider } from './modelSearch';

function make(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    provider: i % 2 === 0 ? 'openrouter' : 'openai',
    model: i % 3 === 0 ? `meta-llama/llama-${i}` : `vendor/model-${i}`,
    display_name: `Model ${i}`,
    default_for: [],
  }));
}

describe('filterModels', () => {
  const models = [
    { provider: 'openai', model: 'gpt-4o', display_name: 'GPT-4o', default_for: [] },
    {
      provider: 'openrouter',
      model: 'meta-llama/llama-3',
      display_name: 'Llama 3',
      default_for: [],
    },
    { provider: 'anthropic', model: 'claude', display_name: 'Claude', default_for: [] },
  ];

  it('returns everything for a blank query', () => {
    expect(filterModels(models, '  ')).toEqual(models);
  });

  it('matches display name and id case-insensitively, preserving order', () => {
    expect(filterModels(models, 'LLAMA').map((m) => m.model)).toEqual(['meta-llama/llama-3']);
    expect(filterModels(models, 'gpt').map((m) => m.provider)).toEqual(['openai']);
    expect(filterModels(models, 'a').map((m) => m.model)).toEqual(['meta-llama/llama-3', 'claude']);
  });

  it('returns nothing when no model matches', () => {
    expect(filterModels(models, 'zzz')).toEqual([]);
  });
});

describe('groupByProvider', () => {
  it('groups in first-appearance order', () => {
    const groups = groupByProvider(make(4));
    expect(groups.map(([p, list]) => [p, list.length])).toEqual([
      ['openrouter', 2],
      ['openai', 2],
    ]);
  });
});

describe('capResults', () => {
  it('leaves short lists alone and reports the hidden remainder otherwise', () => {
    expect(capResults(make(5))).toEqual({ shown: make(5), hidden: 0 });
    const capped = capResults(make(500));
    expect(capped.shown).toHaveLength(MAX_RESULTS);
    expect(capped.hidden).toBe(500 - MAX_RESULTS);
  });
});

describe('performance', () => {
  it('filters, caps and groups 500 models in under 100ms', () => {
    const models = make(500);
    const start = performance.now();
    groupByProvider(capResults(filterModels(models, 'llama')).shown);
    expect(performance.now() - start).toBeLessThan(100);
  });
});
