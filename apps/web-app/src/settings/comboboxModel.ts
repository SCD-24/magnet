import type { ReactNode } from 'react';
import { capResults, filterModels, groupByProvider, type SearchableModels } from './modelSearch';
import { pinValue } from './useModelPicker';

const DEFAULT_LABEL = 'Platform default (not pinned)';
const THOUSAND = 1000;

export interface ModelComboboxProps {
  id: string;
  label: string;
  models: SearchableModels;
  value: string;
  savedValue: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  onChange: (value: string) => void;
}

export interface Item {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
}

function modelId(pin: string): string {
  return (JSON.parse(pin) as [string, string])[1];
}

function contextText(length?: number): string | undefined {
  if (length === undefined) return undefined;
  return `${length >= THOUSAND ? `${Math.round(length / THOUSAND)}k` : length} context`;
}

function toItem(m: SearchableModels[number]): Item {
  const detail = [m.model, contextText(m.context_length)].filter(Boolean).join(' · ');
  return { value: pinValue(m.provider, m.model), label: m.display_name, detail };
}

function matches(item: Item, query: string): boolean {
  return `${item.label} ${item.detail ?? ''}`.toLowerCase().includes(query.trim().toLowerCase());
}

export interface View {
  lead: Item[];
  groups: [string, Item[]][];
  hidden: number;
  flat: Item[];
}

export interface ComboSource {
  view: (query: string) => View;
  labelOf: (value: string) => string;
}

export interface ComboboxProps {
  id: string;
  label: string;
  source: ComboSource;
  value: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  dropdown?: boolean;
  note?: ReactNode;
  onChange: (value: string) => void;
}

function buildView(models: SearchableModels, saved: string, query: string): View {
  const listed = saved === '' || models.some((m) => pinValue(m.provider, m.model) === saved);
  const lead = [{ value: '', label: DEFAULT_LABEL }];
  if (!listed) lead.push({ value: saved, label: `${modelId(saved)} (unavailable)` });
  const shownLead = lead.filter((item) => query.trim() === '' || matches(item, query));
  const { shown, hidden } = capResults(filterModels(models, query));
  const groups = groupByProvider(shown).map(
    ([provider, list]) => [provider, list.map(toItem)] as [string, Item[]],
  );
  const flat = [...shownLead, ...groups.flatMap(([, g]) => g)];
  return { lead: shownLead, groups, hidden, flat };
}

function labelOf(models: SearchableModels, value: string): string {
  if (value === '') return DEFAULT_LABEL;
  const found = models.find((m) => pinValue(m.provider, m.model) === value);
  if (found) return found.display_name;
  return `${modelId(value)} (unavailable)`;
}

export function modelSource(models: SearchableModels, saved: string): ComboSource {
  return {
    view: (query) => buildView(models, saved, query),
    labelOf: (value) => labelOf(models, value),
  };
}

export function statusText(view: View): string {
  if (view.flat.length === 0) return 'No matching models.';
  if (view.hidden > 0) return `${view.hidden} more – keep typing to narrow the list.`;
  return '';
}

export interface Nav {
  open: boolean;
  query: string | null;
  active: number;
}

export const CLOSED: Nav = { open: false, query: null, active: 0 };

export const NO_ACTIVE = -1;

export function openNav(source: ComboSource, value: string, fallback: number): Nav {
  const at = source.view('').flat.findIndex((i) => i.value === value && !i.disabled);
  return { open: true, query: null, active: at < 0 ? fallback : at };
}

export function nextActive(key: string, active: number, items: Item[]): number | null {
  if (items.length === 0) return null;
  const last = items.length - 1;
  const lastEnabled = items.reduce((at, item, i) => (item.disabled ? at : i), NO_ACTIVE);
  const moves: Record<string, number> = {
    ArrowDown: Math.min(active + 1, last),
    ArrowUp: active === NO_ACTIVE ? lastEnabled : Math.max(active - 1, 0),
    Home: 0,
    End: last,
  };
  return key in moves ? moves[key] : null;
}

export function optionId(id: string, view: View, item: Item): string {
  return `${id}-option-${view.flat.indexOf(item)}`;
}
