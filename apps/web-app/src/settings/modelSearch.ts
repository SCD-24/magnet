import type { ListModelsResponse } from '@magnet/api-contract';

export type SearchableModels = ListModelsResponse['models'];

export const MAX_RESULTS = 100;

export function filterModels(models: SearchableModels, query: string): SearchableModels {
  const needle = query.trim().toLowerCase();
  if (needle === '') return models;
  return models.filter(
    (m) => m.display_name.toLowerCase().includes(needle) || m.model.toLowerCase().includes(needle),
  );
}

export function capResults(
  models: SearchableModels,
  max: number = MAX_RESULTS,
): { shown: SearchableModels; hidden: number } {
  if (models.length <= max) return { shown: models, hidden: 0 };
  return { shown: models.slice(0, max), hidden: models.length - max };
}

export function groupByProvider(models: SearchableModels): [string, SearchableModels][] {
  const groups = new Map<string, SearchableModels>();
  for (const option of models) {
    const list = groups.get(option.provider);
    if (list) list.push(option);
    else groups.set(option.provider, [option]);
  }
  return [...groups];
}
