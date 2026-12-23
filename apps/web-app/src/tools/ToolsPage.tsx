import { useMemo, useState } from 'react';
import type { ToolCatalogAction } from '@magnet/api-contract/tool-catalog';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import { SettingsPage } from '../settings/SettingsPage';
import { RISK_LABELS, ToolCard } from './ToolCard';
import type { ToolItem, ToolsApi } from './toolsApi';
import { LOAD_FAILED, useToolDefaults, type ToolsState } from './useToolDefaults';

const LEARN_MORE =
  'Choose which ones new agents get. Changing this does not change agents you already have.';
const ACTION_BUDGET_LIMIT = 120;
const ACTION_BUDGET_WARN = 100;

type ToolStatusFilter = 'all' | 'on' | 'off' | 'changed';
type ToolRiskFilter = 'all' | ToolCatalogAction['risk'];

export interface ToolsPageProps {
  api: ToolsApi;
  onUnauthorized: () => void;
  requestUrl: string;
}

function RequestLink({ url }: { url: string }) {
  if (!url) return null;
  return (
    <footer className="tool-footer">
      <a className="button" href={url} target="_blank" rel="noopener noreferrer">
        Request a tool<span className="visually-hidden"> (opens in a new tab)</span>
      </a>
    </footer>
  );
}

function toolMatches(
  tool: ToolItem,
  query: string,
  status: ToolStatusFilter,
  risk: ToolRiskFilter,
): boolean {
  if (status === 'on' && !tool.includeInNewAgents) return false;
  if (status === 'off' && tool.includeInNewAgents) return false;
  if (status === 'changed' && tool.includeInNewAgents === tool.default) return false;
  if (risk !== 'all' && !tool.actions.some((a) => a.risk === risk)) return false;
  if (!query) return true;
  const actionsText = tool.actions.map((a) => `${a.name} ${a.description}`).join(' ');
  const hay = `${tool.displayName} ${tool.name} ${tool.description} ${actionsText}`.toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

function BudgetSummary({ tools }: { tools: ToolItem[] }) {
  const included = tools.filter((t) => t.includeInNewAgents);
  const actionCount = included.reduce((sum, t) => sum + t.actions.length, 0);
  const changed = tools.filter((t) => t.includeInNewAgents !== t.default).length;
  const nearLimit = actionCount >= ACTION_BUDGET_WARN;
  return (
    <dl className="settings-kpi-strip" aria-label="Tool defaults summary">
      <div className="settings-kpi-card">
        <dt>Included in new agents</dt>
        <dd>{`${included.length} / ${tools.length}`}</dd>
      </div>
      <div className="settings-kpi-card">
        <dt>Default tool actions</dt>
        <dd className={nearLimit ? 'tool-budget-warn' : undefined}>
          {`${actionCount} / ${ACTION_BUDGET_LIMIT}`}
        </dd>
      </div>
      <div className="settings-kpi-card">
        <dt>Changed from default</dt>
        <dd>{changed}</dd>
      </div>
    </dl>
  );
}

function RiskSelect({
  value,
  onChange,
}: {
  value: ToolRiskFilter;
  onChange: (next: ToolRiskFilter) => void;
}) {
  return (
    <label className="agent-sort-label">
      <span className="visually-hidden">Filter tools by risk</span>
      <select
        className="input agent-sort-select"
        aria-label="Filter tools by risk"
        value={value}
        onChange={(event) => onChange(event.target.value as ToolRiskFilter)}
      >
        <option value="all">All risk levels</option>
        {(Object.keys(RISK_LABELS) as ToolCatalogAction['risk'][]).map((risk) => (
          <option key={risk} value={risk}>
            {RISK_LABELS[risk]}
          </option>
        ))}
      </select>
    </label>
  );
}

function statusOptions(tools: ToolItem[]): FilterOption<ToolStatusFilter>[] {
  const on = tools.filter((t) => t.includeInNewAgents).length;
  const changed = tools.filter((t) => t.includeInNewAgents !== t.default).length;
  return [
    { id: 'all', label: 'All', count: tools.length },
    { id: 'on', label: 'On', count: on },
    { id: 'off', label: 'Off', count: tools.length - on },
    { id: 'changed', label: 'Changed', count: changed },
  ];
}

const EMPTY_TOOLS: ToolItem[] = [];

function ToolResults({
  visible,
  state,
  onClear,
}: {
  visible: ToolItem[];
  state: ToolsState;
  onClear: () => void;
}) {
  if (visible.length === 0) {
    return (
      <div className="empty-state">
        <p className="settings-empty">No tools match your filter.</p>
        <button type="button" className="button button-sm" onClick={onClear}>
          Clear filters
        </button>
      </div>
    );
  }
  return (
    <div className="tool-list">
      {visible.map((tool) => (
        <ToolCard
          key={tool.id}
          tool={tool}
          onToggle={(next) => state.setIncluded(tool.id, next)}
          onReset={() => state.reset(tool.id)}
        />
      ))}
    </div>
  );
}

function Cards({ state }: { state: ToolsState }) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<ToolStatusFilter>('all');
  const [risk, setRisk] = useState<ToolRiskFilter>('all');
  const tools = state.phase === 'ready' ? state.tools : EMPTY_TOOLS;
  const trimmed = query.trim().toLowerCase();
  const visible = useMemo(
    () => tools.filter((tool) => toolMatches(tool, trimmed, status, risk)),
    [tools, trimmed, status, risk],
  );
  if (state.phase === 'loading') return <p role="status">Loading the tools…</p>;
  if (state.phase === 'error') {
    return (
      <div className="files-error" role="alert">
        <p>{LOAD_FAILED}</p>
        <button type="button" className="button" onClick={state.retry}>
          Try again
        </button>
      </div>
    );
  }
  const filtered = trimmed !== '' || status !== 'all' || risk !== 'all';
  const clear = (): void => {
    setQuery('');
    setStatus('all');
    setRisk('all');
  };
  return (
    <>
      <BudgetSummary tools={tools} />
      <SettingsFilterBar
        searchLabel="Search tools"
        searchPlaceholder="Search by tool name, description or action…"
        query={query}
        onQueryChange={setQuery}
        filters={statusOptions(tools)}
        activeFilter={status}
        onFilterChange={setStatus}
        filterGroupLabel="Filter tools by status"
        extra={<RiskSelect value={risk} onChange={setRisk} />}
        summary={filtered ? `Showing ${visible.length} of ${tools.length} tools` : undefined}
      />
      <ToolResults visible={visible} state={state} onClear={clear} />
    </>
  );
}

export function ToolsPage({ api, onUnauthorized, requestUrl }: ToolsPageProps) {
  const state = useToolDefaults(api, onUnauthorized);
  return (
    <SettingsPage
      width="list"
      title="Tools"
      description="Tools your agents can use."
      learnMore={<p>{LEARN_MORE}</p>}
    >
      <Cards state={state} />
      <RequestLink url={requestUrl} />
    </SettingsPage>
  );
}
