import { useEffect, useRef } from 'react';
import type { AgentUsage, AgentUsageModel, AgentUsageTotals } from '@magnet/api-contract';
import type { Api, ThreadItem } from '../api';
import type { StreamFactory } from '../stream';
import { formatCost } from './formatCost';
import { useLoad } from './useLoad';

/** Props of AgentUsageSection. */
export interface AgentUsageSectionProps {
  api: Pick<Api, 'getAgentUsage'>;
  agent: { id: string };
  onUnauthorized: () => void;
  /** Live stream; the usage is fetched again after a model call of this agent. */
  stream?: StreamFactory;
}

/** Stream event types after which the agent's usage has changed. */
const REFRESH_EVENTS = new Set(['step.model_call', 'task.completed']);

const COUNT = new Intl.NumberFormat('en-US');

/** Input tokens that were neither read from nor written to the cache; never below 0. */
function uncachedInput(
  t: Pick<AgentUsageTotals, 'input_tokens' | 'cache_read_tokens' | 'cache_write_tokens'>,
): number {
  return Math.max(0, t.input_tokens - t.cache_read_tokens - t.cache_write_tokens);
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Totals({ totals }: { totals: AgentUsageTotals }) {
  return (
    <dl className="usage-totals">
      <Stat label="Calls" value={COUNT.format(totals.calls)} />
      <Stat label="Input tokens (total)" value={COUNT.format(totals.input_tokens)} />
      <Stat label="Cache read tokens" value={COUNT.format(totals.cache_read_tokens)} />
      <Stat label="Cache write tokens" value={COUNT.format(totals.cache_write_tokens)} />
      <Stat label="Uncached input tokens" value={COUNT.format(uncachedInput(totals))} />
      <Stat label="Output tokens" value={COUNT.format(totals.output_tokens)} />
      <Stat label="Cost" value={formatCost(totals.cost_usd_micros, totals.cost_complete)} />
    </dl>
  );
}

function Row({ row }: { row: AgentUsageModel }) {
  return (
    <tr>
      <th scope="row">
        {row.model}
        {row.provider !== '' && <span className="usage-provider"> {row.provider}</span>}
      </th>
      <td>{COUNT.format(row.calls)}</td>
      <td>
        {COUNT.format(row.input_tokens)}
        <div className="usage-provider">{COUNT.format(uncachedInput(row))} uncached</div>
      </td>
      <td>{COUNT.format(row.cache_read_tokens)}</td>
      <td>{COUNT.format(row.cache_write_tokens)}</td>
      <td>{COUNT.format(row.output_tokens)}</td>
      <td>{formatCost(row.cost_usd_micros, row.cost_complete)}</td>
    </tr>
  );
}

function ByModel({ rows }: { rows: AgentUsageModel[] }) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be keyboard focusable
    <div className="usage-scroll" role="region" aria-label="Usage by model" tabIndex={0}>
      <table className="usage-table">
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">Calls</th>
            <th scope="col">Input</th>
            <th scope="col">Cache read</th>
            <th scope="col">Cache write</th>
            <th scope="col">Output</th>
            <th scope="col">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <Row key={`${row.provider}\u0000${row.model}`} row={row} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Rows by cost, highest first; the server orders them by provider, then model. */
function byCost(rows: AgentUsageModel[]): AgentUsageModel[] {
  return [...rows].sort((a, b) => b.cost_usd_micros - a.cost_usd_micros);
}

function Loaded({ usage }: { usage: AgentUsage }) {
  if (usage.totals.calls === 0 && usage.by_model.length === 0) {
    return <p className="settings-help">No model calls yet</p>;
  }
  return (
    <>
      <Totals totals={usage.totals} />
      <ByModel rows={byCost(usage.by_model)} />
    </>
  );
}

/** Whether a stream item says this agent made a model call or finished a task. */
function changesUsage(item: ThreadItem, agentId: string): boolean {
  if (!REFRESH_EVENTS.has(item.type)) return false;
  const fromPayload = (item as { payload?: Record<string, unknown> }).payload?.agentId;
  const owner = typeof fromPayload === 'string' && fromPayload !== '' ? fromPayload : undefined;
  return (owner ?? (item as { agent_id?: string | null }).agent_id) === agentId;
}

/** Fetches again, keeping the shown usage, whenever the stream reports a usage change. */
function useRefreshOnStream(
  stream: StreamFactory | undefined,
  agentId: string,
  refresh: () => void,
): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    if (!stream) return undefined;
    const noop = (): void => undefined;
    return stream({
      onEvent: (item) => changesUsage(item, agentId) && latest.current(),
      onAuthError: noop,
      onReconnect: noop,
    });
  }, [stream, agentId]);
}

function Body({ api, agent, onUnauthorized, stream }: AgentUsageSectionProps) {
  const load = useLoad(() => api.getAgentUsage(agent.id), agent.id, onUnauthorized);
  useRefreshOnStream(stream, agent.id, load.retry);
  if (load.failed) {
    return (
      <div>
        <p className="field-error" role="alert">
          Could not load usage.
        </p>
        <button type="button" className="button" onClick={load.retry}>
          Retry
        </button>
      </div>
    );
  }
  if (!load.data) {
    return (
      <p role="status" className="settings-status">
        Loading usage…
      </p>
    );
  }
  return <Loaded usage={load.data} />;
}

/**
 * Tokens and cost of the agent over the last 30 days: totals and one row per provider and model. A cost with
 * unknown pricing for some calls is shown as "at least", and one with no known price at all as
 * "Cost unknown". A failed load shows an inline Retry and leaves the rest of the panel alone.
 * @param props - backend, the agent and unauthorized handler.
 * @returns the section.
 */
export function AgentUsageSection(props: AgentUsageSectionProps) {
  return (
    <section className="settings-section overview-section" aria-labelledby="usage-heading">
      <h3 id="usage-heading">Usage, last 30 days</h3>
      <Body {...props} />
    </section>
  );
}
