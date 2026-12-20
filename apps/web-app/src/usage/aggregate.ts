import type { AgentUsage, AgentUsageTotals } from '@magnet/api-contract';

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
