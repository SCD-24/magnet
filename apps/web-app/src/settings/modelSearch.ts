import type { ListModelsResponse } from '@magnet/api-contract';

/** Model options as returned by the catalogue. */
export type SearchableModels = ListModelsResponse['models'];

/** Most model rows rendered at once; the rest are reached by typing. */
export const MAX_RESULTS = 100;

/**
 * Filters models by a case-insensitive substring of display name or model id, keeping order.
 * @param models - the catalogue.
 * @param query - text typed by the user; blank matches everything.
 * @returns the matching models.
 */
export function filterModels(models: SearchableModels, query: string): SearchableModels {
  const needle = query.trim().toLowerCase();
  if (needle === '') return models;
  return models.filter(
    (m) => m.display_name.toLowerCase().includes(needle) || m.model.toLowerCase().includes(needle),
  );
}

/**
 * Caps a result list to the rendering limit.
 * @param models - matching models.
 * @param max - row limit.
 * @returns the rows to render and how many were left out.
 */
export function capResults(
  models: SearchableModels,
  max: number = MAX_RESULTS,
): { shown: SearchableModels; hidden: number } {
  if (models.length <= max) return { shown: models, hidden: 0 };
  return { shown: models.slice(0, max), hidden: models.length - max };
}

/**
 * Groups models by provider, in order of first appearance.
 * @param models - the models.
 * @returns provider/models pairs.
 */
export function groupByProvider(models: SearchableModels): [string, SearchableModels][] {
  const groups = new Map<string, SearchableModels>();
  for (const option of models) {
    const list = groups.get(option.provider);
    if (list) list.push(option);
    else groups.set(option.provider, [option]);
  }
  return [...groups];
}
