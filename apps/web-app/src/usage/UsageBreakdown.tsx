import type { AgentUsage } from '@magnet/api-contract';
import { formatCost } from '../agents/formatCost';
import { formatHandle } from '../chat/handle';
import type { AgentUsageRow, ModelUsageRow } from './aggregate';

export type SortKey = 'cost' | 'calls' | 'input' | 'output' | 'agent';

const COUNT = new Intl.NumberFormat('en-US');
const FULL_PERCENT = 100;

const SORT_COLUMNS: ReadonlyArray<{ col: SortKey; label: string }> = [
  { col: 'agent', label: 'Agent' },
  { col: 'calls', label: 'Calls' },
  { col: 'input', label: 'Input' },
  { col: 'output', label: 'Output' },
  { col: 'cost', label: 'Cost' },
];

function AgentName({
  row,
  onOpenAgent,
}: {
  row: AgentUsageRow;
  onOpenAgent?: (id: string) => void;
}) {
  const name = formatHandle(row.handle);
  return (
    <>
      {onOpenAgent && !row.archived ? (
        <button type="button" className="usage-agent-link" onClick={() => onOpenAgent(row.id)}>
          {name}
        </button>
      ) : (
        name
      )}
      {row.archived && <span className="usage-provider"> Archived</span>}
    </>
  );
}

function CostCell({
  costMicros,
  complete,
  maxCostMicros,
}: {
  costMicros: number;
  complete: boolean;
  maxCostMicros: number;
}) {
  const ratio =
    maxCostMicros > 0 ? Math.min(FULL_PERCENT, (costMicros / maxCostMicros) * FULL_PERCENT) : 0;
  return (
    <td>
      <div className="usage-cost-cell">
        <span>{formatCost(costMicros, complete)}</span>
        {maxCostMicros > 0 && (
          <span className="usage-cost-bar" aria-hidden="true">
            <span className="usage-cost-bar-fill" style={{ width: `${ratio}%` }} />
          </span>
        )}
      </div>
    </td>
  );
}

function RowCells({ row, maxCostMicros }: { row: AgentUsageRow; maxCostMicros: number }) {
  if (row.usage === null) {
    return (
      <td colSpan={4} className="usage-failed">
        Could not load usage.
      </td>
    );
  }
  const t: AgentUsage['totals'] = row.usage.totals;
  return (
    <>
      <td>{COUNT.format(t.calls)}</td>
      <td>{COUNT.format(t.input_tokens)}</td>
      <td>{COUNT.format(t.output_tokens)}</td>
      <CostCell
        costMicros={t.cost_usd_micros}
        complete={t.cost_complete}
        maxCostMicros={maxCostMicros}
      />
    </>
  );
}

export function UsageTable({
  visible,
  maxCostMicros = 0,
  sortKey,
  asc,
  onSort,
  onOpenAgent,
}: {
  visible: AgentUsageRow[];
  maxCostMicros?: number;
  sortKey: SortKey;
  asc: boolean;
  onSort: (col: SortKey) => void;
  onOpenAgent?: (id: string) => void;
}) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be keyboard focusable
    <div className="usage-scroll" role="region" aria-label="Usage by agent" tabIndex={0}>
      <table className="usage-table">
        <thead>
          <tr>
            {SORT_COLUMNS.map(({ col, label }) => {
              const current = sortKey === col;
              return (
                <th
                  key={col}
                  scope="col"
                  aria-sort={current ? (asc ? 'ascending' : 'descending') : 'none'}
                >
                  <button type="button" className="usage-sort-button" onClick={() => onSort(col)}>
                    {label}
                    {current && <span aria-hidden="true">{asc ? ' ↑' : ' ↓'}</span>}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {visible.map((row) => (
            <tr key={row.id}>
              <th scope="row">
                <AgentName row={row} onOpenAgent={onOpenAgent} />
              </th>
              <RowCells row={row} maxCostMicros={maxCostMicros} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ModelBreakdown({ models }: { models: ModelUsageRow[] }) {
  if (models.length === 0) return null;
  return (
    <details className="settings-disclosure">
      <summary>{`Usage by model (${models.length})`}</summary>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable table region */}
      <div className="usage-scroll" role="region" aria-label="Usage by model" tabIndex={0}>
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Calls</th>
              <th scope="col">Input</th>
              <th scope="col">Output</th>
              <th scope="col">Cache read</th>
              <th scope="col">Cost</th>
            </tr>
          </thead>
          <tbody>
            {models.map((row) => (
              <tr key={row.key}>
                <th scope="row">
                  <span>{row.model}</span>
                  <span className="usage-provider">{` ${row.provider}`}</span>
                </th>
                <td>{COUNT.format(row.calls)}</td>
                <td>{COUNT.format(row.input_tokens)}</td>
                <td>{COUNT.format(row.output_tokens)}</td>
                <td>{COUNT.format(row.cache_read_tokens)}</td>
                <td>{formatCost(row.cost_usd_micros, row.cost_complete)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
