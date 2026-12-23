import type { AgentUsage } from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { sortByCost, summarize, type AgentUsageRow } from './aggregate';
import { UsagePage } from './UsagePage';
import { MAX_PARALLEL } from './useAllAgentUsage';

function agent(id: string, handle: string): Agent {
  return { id, handle } as Agent;
}

function usage(id: string, micros: number, extra: Partial<AgentUsage['totals']> = {}): AgentUsage {
  return {
    agent_id: id,
    from: '2025-01-01T00:00:00.000Z',
    to: '2025-01-31T00:00:00.000Z',
    totals: {
      calls: micros === 0 ? 0 : 2,
      input_tokens: 1000,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd_micros: micros,
      cost_complete: true,
      ...extra,
    },
    by_model: [],
  };
}

function setup(
  results: Record<string, AgentUsage | Error>,
  props: { agents?: Agent[]; archived?: Agent[]; onOpenAgent?: (id: string) => void } = {},
) {
  const getAgentUsage = jest.fn(async (id: string) => {
    const result = results[id];
    if (result instanceof Error) throw result;
    return result as AgentUsage;
  });
  const onUnauthorized = jest.fn();
  render(
    <UsagePage
      api={{ getAgentUsage }}
      agents={props.agents ?? [agent('A', 'ann'), agent('B', 'bo')]}
      archivedAgents={props.archived ?? []}
      onUnauthorized={onUnauthorized}
      onOpenAgent={props.onOpenAgent}
    />,
  );
  return { getAgentUsage, onUnauthorized };
}

function bodyRows(): HTMLElement[] {
  return within(screen.getByRole('table')).getAllByRole('row').slice(1);
}

describe('UsagePage', () => {
  it('sums every agent and lists them by cost, highest first', async () => {
    setup({ A: usage('A', 500_000), B: usage('B', 2_500_000) });
    expect(screen.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Loading usage');
    await screen.findByRole('table');
    await waitFor(() => expect(screen.getByText('$3.00')).toBeInTheDocument());
    const rows = bodyRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('@bo');
    expect(rows[0]).toHaveTextContent('$2.50');
    expect(rows[1]).toHaveTextContent('@ann');
    expect(screen.getByText('Input tokens (total)').nextElementSibling).toHaveTextContent('2,000');
  });

  it('filters agents by search query and switches period range', async () => {
    const { getAgentUsage } = setup({ A: usage('A', 500_000), B: usage('B', 2_500_000) });
    await screen.findByRole('table');
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search agents' }), {
      target: { value: 'ann' },
    });
    expect(bodyRows()).toHaveLength(1);
    expect(bodyRows()[0]).toHaveTextContent('@ann');
    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Last 7 days' })).toBeInTheDocument();
    await waitFor(() => expect(getAgentUsage).toHaveBeenCalledTimes(4));
  });

  it('counts archived agents and marks them', async () => {
    setup(
      { A: usage('A', 1_000_000), Z: usage('Z', 1_000_000) },
      { agents: [agent('A', 'ann')], archived: [agent('Z', 'old')] },
    );
    await waitFor(() => expect(screen.getByText('$2.00')).toBeInTheDocument());
    const archivedRow = bodyRows().find((row) => row.textContent?.includes('@old'));
    expect(archivedRow).toHaveTextContent('Archived');
    expect(within(archivedRow as HTMLElement).queryByRole('button')).toBeNull();
  });

  it('opens an agent from its name', async () => {
    const onOpenAgent = jest.fn();
    setup({ A: usage('A', 1), B: usage('B', 2) }, { onOpenAgent });
    await screen.findByRole('table');
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: '@ann' }));
    expect(onOpenAgent).toHaveBeenCalledWith('A');
  });

  it('shows a failed agent inline, leaves it out of the totals, and retries only it', async () => {
    const { getAgentUsage } = setup({ A: usage('A', 1_000_000), B: new ApiError(500, 'unknown') });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load usage for 1 agent.');
    expect(screen.getByText('at least $1.00')).toBeInTheDocument();
    expect(bodyRows().at(-1)).toHaveTextContent('@bo');
    expect(bodyRows().at(-1)).toHaveTextContent('Could not load usage.');
    expect(getAgentUsage).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(getAgentUsage).toHaveBeenCalledTimes(3));
    expect(getAgentUsage).toHaveBeenLastCalledWith('B');
  });

  it('calls onUnauthorized when the session ended', async () => {
    const { onUnauthorized } = setup({ A: new ApiError(401, 'unauthorized'), B: usage('B', 1) });
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it('says so when nothing was spent', async () => {
    setup({ A: usage('A', 0), B: usage('B', 0) });
    expect(await screen.findByText('No model calls in the last 30 days.')).toBeVisible();
  });

  it('names the next step with no agents, and loads nothing', () => {
    const { getAgentUsage } = setup({}, { agents: [] });
    expect(screen.getByText(/No agents yet/)).toBeVisible();
    expect(getAgentUsage).not.toHaveBeenCalled();
  });

  it('loads at most a few agents at a time', async () => {
    const agents = Array.from({ length: 10 }, (_, i) => agent(`A${i}`, `a${i}`));
    let inFlight = 0;
    let peak = 0;
    const getAgentUsage = jest.fn(async (id: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return usage(id, 1);
    });
    render(
      <UsagePage
        api={{ getAgentUsage }}
        agents={agents}
        archivedAgents={[]}
        onUnauthorized={jest.fn()}
      />,
    );
    await waitFor(() => expect(getAgentUsage).toHaveBeenCalledTimes(10));
    await waitFor(() => expect(bodyRows()).toHaveLength(10));
    expect(peak).toBeLessThanOrEqual(MAX_PARALLEL);
  });
});

describe('aggregate', () => {
  const row = (id: string, u: AgentUsage | null): AgentUsageRow => ({
    id,
    handle: id,
    archived: false,
    usage: u,
  });

  it('marks the cost incomplete when any loaded cost is, or any agent failed', () => {
    const partial = usage('a', 10, { cost_complete: false });
    expect(summarize([row('a', partial), row('b', usage('b', 5))]).totals.cost_complete).toBe(
      false,
    );
    const summary = summarize([row('a', usage('a', 5)), row('b', null)]);
    expect(summary).toMatchObject({ loaded: 1, failed: 1 });
    expect(summary.totals.cost_complete).toBe(false);
    expect(summarize([]).totals.cost_complete).toBe(true);
  });

  it('sorts by cost, then calls, then handle, with failed rows last', () => {
    const sorted = sortByCost([
      row('z', null),
      row('b', usage('b', 5)),
      row('a', usage('a', 5)),
      row('c', usage('c', 9)),
      row('y', null),
    ]);
    expect(sorted.map((r) => r.id)).toEqual(['c', 'a', 'b', 'y', 'z']);
  });
});
