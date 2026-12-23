import { useMemo, useState } from 'react';
import type { AgentUsage } from '@magnet/api-contract';
import type { AgentUsageRange } from '../agentsApi';
import type { Agent, Api } from '../api';
import { formatCost } from '../agents/formatCost';
import { formatHandle } from '../chat/handle';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import { SettingsPage, SettingsSection } from '../settings/SettingsPage';
import { aggregateModels, sortByCost, summarize, type AgentUsageRow } from './aggregate';
import { ModelBreakdown, UsageTable, type SortKey } from './UsageBreakdown';
import { useAllAgentUsage } from './useAllAgentUsage';

export interface UsagePageProps {
  api: Pick<Api, 'getAgentUsage'>;
  agents: Agent[];
  archivedAgents: Agent[];
  onUnauthorized: () => void;
  onOpenAgent?: (id: string) => void;
}

const DAYS_WEEK = 7;
const DAYS_MONTH = 30;
const DAYS_QUARTER = 90;

type PeriodDays = typeof DAYS_WEEK | typeof DAYS_MONTH | typeof DAYS_QUARTER;
type UsageFilter = 'all' | 'active' | 'archived' | 'spent';

const PERIODS: ReadonlyArray<PeriodDays> = [DAYS_WEEK, DAYS_MONTH, DAYS_QUARTER];
const DEFAULT_PERIOD: PeriodDays = DAYS_MONTH;
const MS_PER_DAY = 86_400_000;
const COUNT = new Intl.NumberFormat('en-US');

function rangeFor(days: PeriodDays): AgentUsageRange | undefined {
  if (days === DEFAULT_PERIOD) return undefined;
  const now = new Date();
  const from = new Date(now.getTime() - days * MS_PER_DAY);
  return { from: from.toISOString(), to: now.toISOString() };
}

function Totals({ rows }: { rows: AgentUsageRow[] }) {
  const { totals } = summarize(rows);
  return (
    <dl className="settings-kpi-strip">
      <div className="settings-kpi-card">
        <dt>Cost</dt>
        <dd>{formatCost(totals.cost_usd_micros, totals.cost_complete)}</dd>
      </div>
      <div className="settings-kpi-card">
        <dt>Calls</dt>
        <dd>{COUNT.format(totals.calls)}</dd>
      </div>
      <div className="settings-kpi-card">
        <dt>Input tokens (total)</dt>
        <dd>{COUNT.format(totals.input_tokens)}</dd>
      </div>
      <div className="settings-kpi-card">
        <dt>Output tokens</dt>
        <dd>{COUNT.format(totals.output_tokens)}</dd>
      </div>
      {totals.cache_read_tokens > 0 && (
        <div className="settings-kpi-card">
          <dt>Cache read tokens</dt>
          <dd>{COUNT.format(totals.cache_read_tokens)}</dd>
        </div>
      )}
    </dl>
  );
}

function sortRows(rows: AgentUsageRow[], key: SortKey, asc: boolean): AgentUsageRow[] {
  if (key === 'cost' && !asc) return sortByCost(rows);
  const dir = asc ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (a.usage === null || b.usage === null) {
      if (a.usage === b.usage) return a.handle.localeCompare(b.handle);
      return a.usage === null ? 1 : -1;
    }
    if (key === 'agent') return dir * a.handle.localeCompare(b.handle);
    const val = (u: AgentUsage['totals']) => {
      if (key === 'calls') return u.calls;
      if (key === 'input') return u.input_tokens;
      if (key === 'output') return u.output_tokens;
      return u.cost_usd_micros;
    };
    return dir * (val(a.usage.totals) - val(b.usage.totals)) || a.handle.localeCompare(b.handle);
  });
}

function filterUsageRows(
  rows: AgentUsageRow[],
  query: string,
  filter: UsageFilter,
): AgentUsageRow[] {
  const trimmed = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (filter === 'active' && row.archived) return false;
    if (filter === 'archived' && !row.archived) return false;
    if (filter === 'spent' && (!row.usage || row.usage.totals.calls === 0)) return false;
    if (!trimmed) return true;
    return formatHandle(row.handle).toLowerCase().includes(trimmed);
  });
}

function usageFilters(rows: AgentUsageRow[]): FilterOption<UsageFilter>[] {
  const archived = rows.filter((r) => r.archived).length;
  const spent = rows.filter((r) => r.usage && r.usage.totals.calls > 0).length;
  const options: FilterOption<UsageFilter>[] = [
    { id: 'all', label: 'All', count: rows.length },
    { id: 'spent', label: 'With spend', count: spent },
  ];
  if (archived > 0) {
    options.push(
      { id: 'active', label: 'Active', count: rows.length - archived },
      { id: 'archived', label: 'Archived', count: archived },
    );
  }
  return options;
}

function ByAgent(props: { rows: AgentUsageRow[]; onOpenAgent?: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<UsageFilter>('all');
  const [sortKey, setSortKey] = useState<SortKey>('cost');
  const [asc, setAsc] = useState(false);
  const toggleSort = (col: SortKey): void => {
    if (col === sortKey) setAsc((v) => !v);
    else {
      setSortKey(col);
      setAsc(col === 'agent');
    }
  };
  const visible = useMemo(
    () => sortRows(filterUsageRows(props.rows, query, filter), sortKey, asc),
    [props.rows, query, filter, sortKey, asc],
  );
  const maxCost = useMemo(
    () =>
      props.rows.reduce((peak, row) => Math.max(peak, row.usage?.totals.cost_usd_micros ?? 0), 0),
    [props.rows],
  );
  const filtered = query.trim() !== '' || filter !== 'all';
  return (
    <>
      {props.rows.length > 1 && (
        <SettingsFilterBar
          searchLabel="Search agents"
          searchPlaceholder="Search agents by handle…"
          query={query}
          onQueryChange={setQuery}
          filters={usageFilters(props.rows)}
          activeFilter={filter}
          onFilterChange={setFilter}
          filterGroupLabel="Filter usage rows"
          summary={
            filtered ? `Showing ${visible.length} of ${props.rows.length} agents` : undefined
          }
        />
      )}
      <UsageTable
        visible={visible}
        maxCostMicros={maxCost}
        sortKey={sortKey}
        asc={asc}
        onSort={toggleSort}
        onOpenAgent={props.onOpenAgent}
      />
    </>
  );
}

function FailedNote({ failed, onRetry }: { failed: number; onRetry: () => void }) {
  if (failed === 0) return null;
  const who = failed === 1 ? '1 agent' : `${failed} agents`;
  return (
    <div>
      <p className="field-error" role="alert">
        Could not load usage for {who}. The totals leave out their spend.
      </p>
      <button type="button" className="button" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

function rowsOf(props: UsagePageProps, outcomes: Record<string, AgentUsage | 'failed'>) {
  const archived = new Set(props.archivedAgents.map((agent) => agent.id));
  return [...props.agents, ...props.archivedAgents].flatMap((agent): AgentUsageRow[] => {
    const outcome = outcomes[agent.id];
    if (outcome === undefined) return [];
    const usage = outcome === 'failed' ? null : outcome;
    return [{ id: agent.id, handle: agent.handle, archived: archived.has(agent.id), usage }];
  });
}

function Progress({ done, total }: { done: number; total: number }) {
  const text = done < total ? `Loading usage… ${done} of ${total} agents` : '';
  return (
    <p role="status" className="settings-status">
      {text}
    </p>
  );
}

interface LoadedProps {
  rows: AgentUsageRow[];
  total: number;
  days: PeriodDays;
  onRetry: () => void;
  onOpenAgent?: (id: string) => void;
}

function Loaded({ rows, total, days, onRetry, onOpenAgent }: LoadedProps) {
  const { totals, failed } = summarize(rows);
  const settled = rows.length === total;
  const models = useMemo(() => aggregateModels(rows), [rows]);
  return (
    <>
      <Progress done={rows.length} total={total} />
      <FailedNote failed={failed} onRetry={onRetry} />
      {settled && failed === 0 && totals.calls === 0 ? (
        <p className="settings-help">{`No model calls in the last ${days} days.`}</p>
      ) : (
        <Totals rows={rows} />
      )}
      <ByAgent rows={rows} onOpenAgent={onOpenAgent} />
      <ModelBreakdown models={models} />
    </>
  );
}

function PeriodControls({
  days,
  onDays,
  onReload,
}: {
  days: PeriodDays;
  onDays: (days: PeriodDays) => void;
  onReload: () => void;
}) {
  return (
    <>
      <div className="skill-filters" role="group" aria-label="Usage period">
        {PERIODS.map((period) => (
          <button
            key={period}
            type="button"
            className="button button-sm skill-filter"
            aria-pressed={days === period}
            onClick={() => onDays(period)}
          >
            {`${period}d`}
          </button>
        ))}
      </div>
      <button type="button" className="button button-sm" onClick={onReload}>
        Refresh
      </button>
    </>
  );
}

export function UsagePage(props: UsagePageProps) {
  const [days, setDays] = useState<PeriodDays>(DEFAULT_PERIOD);
  const range = useMemo(() => rangeFor(days), [days]);
  const everyone = useMemo(
    () => [...props.agents, ...props.archivedAgents],
    [props.agents, props.archivedAgents],
  );
  const { outcomes, retryFailed, reload } = useAllAgentUsage({ ...props, range }, everyone);
  const rows = rowsOf(props, outcomes);
  return (
    <SettingsPage
      width="list"
      title="Usage"
      description="Model calls, tokens and cost across your agents."
      actions={
        everyone.length > 0 ? (
          <PeriodControls days={days} onDays={setDays} onReload={reload} />
        ) : undefined
      }
    >
      <SettingsSection title={`Last ${days} days`} headingId="usage-all-heading">
        {everyone.length === 0 ? (
          <p className="settings-help">No agents yet. Create an agent to see what it spends.</p>
        ) : rows.length === 0 ? (
          <Progress done={0} total={everyone.length} />
        ) : (
          <Loaded
            rows={rows}
            total={everyone.length}
            days={days}
            onRetry={retryFailed}
            onOpenAgent={props.onOpenAgent}
          />
        )}
      </SettingsSection>
    </SettingsPage>
  );
}
