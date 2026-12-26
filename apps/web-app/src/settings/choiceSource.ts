import type { ComboSource, Item, View } from './comboboxModel';

export interface Choice {
  value: string;
  label: string;
  detail?: string;
  search: string;
}

export interface SavedChoice {
  value: string;
  label: string;
}

interface NamedModel {
  display_name: string;
  provider: string;
  model: string;
}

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

export function choiceSource(choices: Choice[], saved: SavedChoice): ComboSource {
  const offered = (value: string): Choice | undefined => choices.find((c) => c.value === value);
  const labelOf = (value: string): string => {
    const choice = offered(value);
    if (choice) return choice.label;
    return `${value === saved.value ? saved.label : modelOf(value)} (not connected)`;
  };
  const savedIsGone = saved.value !== '' && !offered(saved.value);
  const gone: Item[] = savedIsGone
    ? [{ value: saved.value, label: labelOf(saved.value), disabled: true }]
    : [];
  const view = (query: string): View => {
    const needle = query.trim().toLowerCase();
    const found = choices.filter((c) => c.search.toLowerCase().includes(needle));
    const lead = needle === '' ? [...found, ...gone] : found;
    return { lead, groups: [], hidden: 0, flat: lead };
  };
  return { view, labelOf };
}
