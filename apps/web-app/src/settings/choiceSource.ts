import type { ComboSource, Item } from './comboboxModel';

export interface Choice {
  value: string;
  label: string;
  detail?: string;
  search: string;
}

export interface SavedChoice {
  value: string;
  label: string;
  refused?: boolean;
}

export interface MissingRule {
  known: boolean;
  suffix: string;
}

interface NamedModel {
  display_name: string;
  provider: string;
  model: string;
}

const NOT_CONNECTED: MissingRule = { known: true, suffix: 'not connected' };

export function emptyChoice(label: string): Choice {
  return { value: '', label, search: label };
}

export function modelChoice(value: string, from: string, m: NamedModel): Choice {
  const label = `${m.display_name} · ${from}`;
  return {
    value,
    label,
    detail: m.model === m.display_name ? undefined : m.model,
    search: `${label} ${m.provider} ${m.model}`,
  };
}

function modelOf(value: string): string {
  try {
    const parts: unknown = JSON.parse(value);
    return Array.isArray(parts) ? String(parts.at(-1) ?? '') : value;
  } catch {
    return value;
  }
}

export function choiceSource(
  choices: Choice[],
  saved: SavedChoice,
  missing: MissingRule = NOT_CONNECTED,
): ComboSource {
  const offered = (value: string): Choice | undefined => choices.find((c) => c.value === value);
  const labelOf = (value: string): string => {
    const choice = offered(value);
    if (choice) return choice.label;
    const isSaved = value === saved.value;
    const name = isSaved ? saved.label : modelOf(value);
    const flagged = missing.known || (isSaved && saved.refused);
    return flagged ? `${name} (${missing.suffix})` : name;
  };
  const savedIsGone = saved.value !== '' && !offered(saved.value);
  const gone: Item[] = savedIsGone
    ? [{ value: saved.value, label: labelOf(saved.value), disabled: true }]
    : [];
  const view = (query: string): Item[] => {
    const needle = query.trim().toLowerCase();
    const found = choices.filter((c) => c.search.toLowerCase().includes(needle));
    return needle === '' ? [...found, ...gone] : found;
  };
  return { view, labelOf, known: missing.known };
}
