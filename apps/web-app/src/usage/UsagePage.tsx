import type { AgentUsage } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { formatCost } from '../agents/formatCost';
import { formatHandle } from '../chat/handle';
import { SettingsPage, SettingsSection } from '../settings/SettingsPage';
import { sortByCost, summarize, type AgentUsageRow } from './aggregate';
import { useAllAgentUsage } from './useAllAgentUsage';

/** Props of UsagePage. */
export interface UsagePageProps {
  api: Pick<Api, 'getAgentUsage'>;
  /** Active agents. */
  agents: Agent[];
  /** Archived agents; their past spend still counts. */
  archivedAgents: Agent[];
  onUnauthorized: () => void;
  /** Opens an agent's chat, where its Overview tab shows the per-model breakdown. */
  onOpenAgent?: (id: string) => void;
}

const COUNT = new Intl.NumberFormat('en-US');

function Totals({ rows }: { rows: AgentUsageRow[] }) {
  const { totals } = summarize(rows);
  return (
    <dl className="usage-totals">
      <div>
        <dt>Cost</dt>
        <dd>{formatCost(totals.cost_usd_micros, totals.cost_complete)}</dd>
      </div>
      <div>
        <dt>Calls</dt>
        <dd>{COUNT.format(totals.calls)}</dd>
      </div>
      <div>
        <dt>Input tokens (total)</dt>
        <dd>{COUNT.format(totals.input_tokens)}</dd>
      </div>
      <div>
        <dt>Output tokens</dt>
        <dd>{COUNT.format(totals.output_tokens)}</dd>
      </div>
    </dl>
  );
}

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

function RowCells({ row }: { row: AgentUsageRow }) {
  if (row.usage === null) {
    return (
      <td colSpan={4} className="usage-failed">
        Could not load usage.
      </td>
    );
  }
  const t = row.usage.totals;
  return (
    <>
      <td>{COUNT.format(t.calls)}</td>
      <td>{COUNT.format(t.input_tokens)}</td>
      <td>{COUNT.format(t.output_tokens)}</td>
      <td>{formatCost(t.cost_usd_micros, t.cost_complete)}</td>
    </>
  );
}

function TableHead() {
  return (
    <thead>
      <tr>
        <th scope="col">Agent</th>
        <th scope="col">Calls</th>
        <th scope="col">Input</th>
        <th scope="col">Output</th>
        <th scope="col">Cost</th>
      </tr>
    </thead>
  );
}

function ByAgent(props: { rows: AgentUsageRow[]; onOpenAgent?: (id: string) => void }) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be keyboard focusable
    <div className="usage-scroll" role="region" aria-label="Usage by agent" tabIndex={0}>
      <table className="usage-table">
        <TableHead />
        <tbody>
          {sortByCost(props.rows).map((row) => (
            <tr key={row.id}>
              <th scope="row">
                <AgentName row={row} onOpenAgent={props.onOpenAgent} />
              </th>
              <RowCells row={row} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FailedNote({ failed, onRetry }: { failed: number; onRetry: () => void }) {
  if (failed === 0) return null;
  const who = failed === 1 ? '1 agent' : ` agents`;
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

/** One row per agent whose usage has settled, and which of them are archived. */
function rowsOf(props: UsagePageProps, outcomes: Record<string, AgentUsage | 'failed'>) {
  const archived = new Set(props.archivedAgents.map((agent) => agent.id));
  return [...props.agents, ...props.archivedAgents].flatMap((agent): AgentUsageRow[] => {
    const outcome = outcomes[agent.id];
    if (outcome === undefined) return [];
    const usage = outcome === 'failed' ? null : outcome;
    return [{ id: agent.id, handle: agent.handle, archived: archived.has(agent.id), usage }];
  });
}

/** Progress while some agents are still loading; an empty polite region otherwise. */
function Progress({ done, total }: { done: number; total: number }) {
  const text = done < total ? `Loading usage…  of  agents` : '';
  return (
    <p role="status" className="settings-status">
      {text}
    </p>
  );
}

interface LoadedProps {
  rows: AgentUsageRow[];
  total: number;
  onRetry: () => void;
  onOpenAgent?: (id: string) => void;
}

function Loaded({ rows, total, onRetry, onOpenAgent }: LoadedProps) {
  const { totals, failed } = summarize(rows);
  const settled = rows.length === total;
  return (
    <>
      <Progress done={rows.length} total={total} />
      <FailedNote failed={failed} onRetry={onRetry} />
      {settled && failed === 0 && totals.calls === 0 ? (
        <p className="settings-help">No model calls in the last 30 days.</p>
      ) : (
        <Totals rows={rows} />
      )}
      <ByAgent rows={rows} onOpenAgent={onOpenAgent} />
    </>
  );
}

function Content(props: UsagePageProps) {
  const everyone = [...props.agents, ...props.archivedAgents];
  const { outcomes, retryFailed } = useAllAgentUsage(props, everyone);
  if (everyone.length === 0) {
    return <p className="settings-help">No agents yet. Create an agent to see what it spends.</p>;
  }
  const rows = rowsOf(props, outcomes);
  if (rows.length === 0) return <Progress done={0} total={everyone.length} />;
  const { onOpenAgent } = props;
  return <Loaded {...{ rows, onOpenAgent }} total={everyone.length} onRetry={retryFailed} />;
}

/**
 * Settings, Usage: the last 30 days of model calls, tokens and cost across all agents, then one row per agent
 * by cost. The per-model breakdown stays in each agent's Overview tab. An agent whose usage fails to load shows
 * inline and is left out of the totals, with one Retry for the failed ones.
 * @param props - the backend, the agents and handlers.
 * @returns the page.
 */
export function UsagePage(props: UsagePageProps) {
  return (
    <SettingsPage title="Usage" description="Model calls, tokens and cost across your agents.">
      <SettingsSection title="Last 30 days" headingId="usage-all-heading">
        <Content {...props} />
      </SettingsSection>
    </SettingsPage>
  );
}
