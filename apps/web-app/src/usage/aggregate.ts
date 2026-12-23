import type { AgentUsage, AgentUsageModel, AgentUsageTotals } from '@magnet/api-contract';

export interface AgentUsageRow {
  id: string;
  handle: string;
  archived: boolean;
  usage: AgentUsage | null;
}

export interface UsageSummary {
  totals: AgentUsageTotals;
  loaded: number;
  failed: number;
}

export interface ModelUsageRow {
  key: string;
  provider: string;
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cost_usd_micros: number;
  cost_complete: boolean;
}

const EMPTY: AgentUsageTotals = {
  calls: 0,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_usd_micros: 0,
  cost_complete: true,
};

function add(sum: AgentUsageTotals, next: AgentUsageTotals): AgentUsageTotals {
  return {
    calls: sum.calls + next.calls,
    input_tokens: sum.input_tokens + next.input_tokens,
    output_tokens: sum.output_tokens + next.output_tokens,
    cache_read_tokens: sum.cache_read_tokens + next.cache_read_tokens,
    cache_write_tokens: sum.cache_write_tokens + next.cache_write_tokens,
    cost_usd_micros: sum.cost_usd_micros + next.cost_usd_micros,
    cost_complete: sum.cost_complete && next.cost_complete,
  };
}

export function summarize(rows: AgentUsageRow[]): UsageSummary {
  let totals = EMPTY;
  let loaded = 0;
  for (const row of rows) {
    if (row.usage) {
      totals = add(totals, row.usage.totals);
      loaded += 1;
    }
  }
  const failed = rows.length - loaded;
  return {
    totals: {
      ...totals,
      cost_usd_micros: totals.cost_usd_micros,
      cost_complete: totals.cost_complete && failed === 0,
    },
    loaded,
    failed,
  };
}

export function sortByCost(rows: AgentUsageRow[]): AgentUsageRow[] {
  return [...rows].sort((a, b) => {
    if (a.usage === null || b.usage === null) {
      if (a.usage === b.usage) return a.handle.localeCompare(b.handle);
      return a.usage === null ? 1 : -1;
    }
    return (
      b.usage.totals.cost_usd_micros - a.usage.totals.cost_usd_micros ||
      b.usage.totals.calls - a.usage.totals.calls ||
      a.handle.localeCompare(b.handle)
    );
  });
}

function mergeModel(prev: ModelUsageRow | undefined, entry: AgentUsageModel): ModelUsageRow {
  const key = `${entry.provider}:${entry.model}`;
  if (!prev) {
    return {
      key,
      provider: entry.provider,
      model: entry.model,
      calls: entry.calls,
      input_tokens: entry.input_tokens,
      output_tokens: entry.output_tokens,
      cache_read_tokens: entry.cache_read_tokens,
      cost_usd_micros: entry.cost_usd_micros,
      cost_complete: entry.cost_complete,
    };
  }
  return {
    ...prev,
    calls: prev.calls + entry.calls,
    input_tokens: prev.input_tokens + entry.input_tokens,
    output_tokens: prev.output_tokens + entry.output_tokens,
    cache_read_tokens: prev.cache_read_tokens + entry.cache_read_tokens,
    cost_usd_micros: prev.cost_usd_micros + entry.cost_usd_micros,
    cost_complete: prev.cost_complete && entry.cost_complete,
  };
}

export function aggregateModels(rows: AgentUsageRow[]): ModelUsageRow[] {
  const map = new Map<string, ModelUsageRow>();
  for (const row of rows) {
    if (!row.usage) continue;
    for (const entry of row.usage.by_model) {
      const key = `${entry.provider}:${entry.model}`;
      map.set(key, mergeModel(map.get(key), entry));
    }
  }
  return [...map.values()].sort(
    (a, b) =>
      b.cost_usd_micros - a.cost_usd_micros || b.calls - a.calls || a.model.localeCompare(b.model),
  );
}
