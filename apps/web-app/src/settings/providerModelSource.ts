import type { ModelTierStatus } from '@magnet/api-contract';
import { choiceSource, emptyChoice, type Choice } from './choiceSource';
import type { ComboSource } from './comboboxModel';
import { pinParts } from './modelPin';
import { providerLabel } from './providerNames';
import { pinValue, type ModelOptions } from './useModelPicker';

const THOUSAND = 1000;

export interface PickerCatalog {
  models: ModelOptions | null;
  saved: string;
  status?: ModelTierStatus;
  missing: string;
}

function contextText(length?: number): string | undefined {
  if (length === undefined) return undefined;
  return `${length >= THOUSAND ? `${Math.round(length / THOUSAND)}k` : length} context`;
}

function providerChoice(provider: string): Choice {
  const label = providerLabel(provider);
  return { value: provider, label, search: `${label} ${provider}` };
}

function modelChoice(m: ModelOptions[number]): Choice {
  const id = m.model === m.display_name ? undefined : m.model;
  const detail = [id, contextText(m.context_length)].filter(Boolean).join(' · ');
  return {
    value: pinValue(m.provider, m.model),
    label: m.display_name,
    detail,
    search: `${m.display_name} ${m.model}`,
  };
}

export function offersProvider(models: ModelOptions | null, provider: string): boolean {
  return models === null || models.some((m) => m.provider === provider);
}

export function providerSource(catalog: PickerCatalog, emptyLabel: string): ComboSource {
  const { models, status, missing } = catalog;
  const { provider } = pinParts(catalog.saved);
  const offered = [...new Set((models ?? []).map((m) => m.provider))];
  const choices = [emptyChoice(emptyLabel), ...offered.map(providerChoice)];
  const refused = status === 'provider_disconnected';
  const saved = { value: provider, label: providerLabel(provider), refused };
  return choiceSource(choices, saved, { known: models !== null, suffix: missing });
}

export function modelSource(catalog: PickerCatalog, provider: string): ComboSource {
  const { models, status, missing } = catalog;
  const pinned = pinParts(catalog.saved);
  const choices = (models ?? []).filter((m) => m.provider === provider).map(modelChoice);
  const saved =
    pinned.provider === provider
      ? { value: catalog.saved, label: pinned.model, refused: status === 'model_unavailable' }
      : { value: '', label: '' };
  const source = choiceSource(choices, saved, { known: choices.length > 0, suffix: missing });
  return {
    view: source.view,
    labelOf: (value) => (pinParts(value).model === '' ? '' : source.labelOf(value)),
  };
}
