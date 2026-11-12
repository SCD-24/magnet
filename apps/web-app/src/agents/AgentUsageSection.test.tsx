import type { AgentUsage, AgentUsageModel } from '@magnet/api-contract';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type ThreadItem } from '../api';
import type { StreamFactory, StreamHandlers } from '../stream';
import { AgentUsageSection, MAX_TRACKED_TASKS } from './AgentUsageSection';

const FIELDS = {
  cache_read_tokens: 0,
  cache_write_tokens: 0,
};

function model(name: string, extra: Partial<AgentUsageModel> = {}): AgentUsageModel {
  return {
    provider: 'anthropic',
    model: name,
    calls: 3,
    input_tokens: 12_000,
    output_tokens: 3_400,
    cost_usd_micros: 1_500_000,
    cost_complete: true,
    ...FIELDS,
    ...extra,
  };
}

function usage(rows: AgentUsageModel[]): AgentUsage {
  const sum = (pick: (m: AgentUsageModel) => number): number =>
    rows.reduce((total, m) => total + pick(m), 0);
  return {
    agent_id: 'A1',
    from: '2025-01-01T00:00:00.000Z',
    to: '2025-01-31T00:00:00.000Z',
    totals: {
      calls: sum((m) => m.calls),
      input_tokens: sum((m) => m.input_tokens),
      output_tokens: sum((m) => m.output_tokens),
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd_micros: sum((m) => m.cost_usd_micros),
      cost_complete: rows.every((m) => m.cost_complete),
    },
    by_model: rows,
  };
}

function totalsList(): HTMLElement {
  return document.querySelector('.usage-totals') as HTMLElement;
}

function statValue(totals: HTMLElement, label: string): string | null | undefined {
  return within(totals).getByText(label).nextElementSibling?.textContent;
}

function setup(result: AgentUsage | Error) {
  const getAgentUsage = jest.fn();
  if (result instanceof Error) getAgentUsage.mockRejectedValue(result);
  else getAgentUsage.mockResolvedValue(result);
  const onUnauthorized = jest.fn();
  render(
    <AgentUsageSection
      api={{ getAgentUsage }}
      agent={{ id: 'A1' }}
      onUnauthorized={onUnauthorized}
    />,
  );
  return { getAgentUsage, onUnauthorized };
}

describe('AgentUsageSection', () => {
  it('shows totals and a row per model', async () => {
    const { getAgentUsage } = setup(
      usage([model('claude-sonnet-4'), model('gpt-5', { calls: 1, cost_usd_micros: 500_000 })]),
    );
    expect(screen.getByRole('status')).toHaveTextContent('Loading usage');
    expect(await screen.findByRole('table')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Usage, last 30 days' })).toBeVisible();
    expect(getAgentUsage).toHaveBeenCalledWith('A1');
    const totals = totalsList();
    expect(within(totals).getByText('4')).toBeInTheDocument();
    expect(statValue(totals, 'Input tokens (total)')).toBe('24,000');
    expect(within(totals).getByText('$2.00')).toBeInTheDocument();
    const table = screen.getByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(within(rows[1] as HTMLElement).getByRole('rowheader')).toHaveTextContent(
      'claude-sonnet-4',
    );
    expect(rows[1]).toHaveTextContent('12,000');
    expect(rows[1]).toHaveTextContent('3,400');
    expect(rows[1]).toHaveTextContent('$1.50');
    expect(rows[2]).toHaveTextContent('gpt-5');
    expect(rows[2]).toHaveTextContent('$0.50');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map((h) => h.textContent)).toEqual([
      'Model',
      'Calls',
      'Input',
      'Cache read',
      'Cache write',
      'Output',
      'Cost',
    ]);
    headers.forEach((h) => expect(h).toHaveAttribute('scope', 'col'));
  });

  it('shows cache read, cache write and the uncached remainder in the totals and a model row', async () => {
    const row = model('claude-sonnet-4', {
      input_tokens: 10_000,
      cache_read_tokens: 4_000,
      cache_write_tokens: 3_000,
    });
    const result = usage([row]);
    result.totals.cache_read_tokens = 4_000;
    result.totals.cache_write_tokens = 3_000;
    setup(result);
    const table = await screen.findByRole('table');
    const totals = totalsList();
    expect(statValue(totals, 'Input tokens (total)')).toBe('10,000');
    expect(statValue(totals, 'Cache read tokens')).toBe('4,000');
    expect(statValue(totals, 'Cache write tokens')).toBe('3,000');
    expect(statValue(totals, 'Uncached input tokens')).toBe('3,000');
    const cells = within(within(table).getAllByRole('row')[1] as HTMLElement).getAllByRole('cell');
    expect(cells[1]).toHaveTextContent('10,000');
    expect(cells[1]).toHaveTextContent('3,000 uncached');
    expect(cells[2]).toHaveTextContent(/^4,000$/);
    expect(cells[3]).toHaveTextContent(/^3,000$/);
  });

  it('shows 0 uncached, not a negative number, when cache read plus write exceeds input', async () => {
    const row = model('odd', {
      input_tokens: 1_000,
      cache_read_tokens: 800,
      cache_write_tokens: 700,
    });
    const result = usage([row]);
    result.totals.cache_read_tokens = 800;
    result.totals.cache_write_tokens = 700;
    setup(result);
    const table = await screen.findByRole('table');
    expect(statValue(totalsList(), 'Uncached input tokens')).toBe('0');
    expect(within(table).getAllByRole('row')[1]).toHaveTextContent('0 uncached');
    expect(table).not.toHaveTextContent('-');
  });

  it('shows 0 cache tokens for rows without cache activity', async () => {
    setup(usage([model('plain')]));
    const table = await screen.findByRole('table');
    const cells = within(within(table).getAllByRole('row')[1] as HTMLElement).getAllByRole('cell');
    expect(cells[2]).toHaveTextContent(/^0$/);
    expect(cells[3]).toHaveTextContent(/^0$/);
    expect(statValue(totalsList(), 'Cache read tokens')).toBe('0');
    expect(statValue(totalsList(), 'Cache write tokens')).toBe('0');
  });

  it('sorts the model rows by cost, highest first', async () => {
    setup(
      usage([
        model('a-cheap', { cost_usd_micros: 100_000 }),
        model('b-dear', { cost_usd_micros: 9_000_000 }),
        model('c-mid', { cost_usd_micros: 2_000_000 }),
      ]),
    );
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    expect(
      rows.slice(1).map((r) => within(r).getByRole('rowheader').firstChild?.textContent),
    ).toEqual(['b-dear', 'c-mid', 'a-cheap']);
  });

  it('shows the provider as secondary text and keeps the same model under two providers apart', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    setup(
      usage([
        model('claude-sonnet-4', { provider: 'anthropic', calls: 2, cost_usd_micros: 2_000_000 }),
        model('claude-sonnet-4', { provider: 'openrouter', calls: 1, cost_usd_micros: 500_000 }),
      ]),
    );
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    expect(rows).toHaveLength(3);
    const first = within(rows[1] as HTMLElement).getByRole('rowheader');
    expect(first).toHaveTextContent('claude-sonnet-4 anthropic');
    expect(first.querySelector('.usage-provider')).toHaveTextContent('anthropic');
    expect(rows[1]).toHaveTextContent('2');
    expect(rows[2]).toHaveTextContent('claude-sonnet-4 openrouter');
    expect(rows[2]).toHaveTextContent('$0.50');
    // Distinct React keys: no duplicate-key warning for the two rows of one model.
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('omits the provider text when the event recorded none', async () => {
    setup(usage([model('legacy-model', { provider: '' })]));
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    const header = within(rows[1] as HTMLElement).getByRole('rowheader');
    expect(header.querySelector('.usage-provider')).toBeNull();
    expect(header).toHaveTextContent(/^legacy-model$/);
  });

  it('marks incomplete costs as at least, in the total and the model row', async () => {
    setup(usage([model('claude-sonnet-4'), model('mystery', { cost_complete: false })]));
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).not.toHaveTextContent('at least');
    expect(rows[2]).toHaveTextContent('at least $1.50');
    const totals = totalsList();
    expect(totals).toHaveTextContent('at least $3.00');
  });

  it('shows Cost unknown, not at least $0.00, when no call has a known price', async () => {
    setup(usage([model('mystery', { cost_usd_micros: 0, cost_complete: false })]));
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    expect(within(rows[1] as HTMLElement).getByText('Cost unknown')).toBeInTheDocument();
    expect(within(totalsList()).getByText('Cost unknown')).toBeInTheDocument();
    expect(screen.queryByText(/at least/)).not.toBeInTheDocument();
  });

  it('shows an empty state when there were no calls', async () => {
    setup(usage([]));
    expect(await screen.findByText('No model calls yet')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows an inline error and retries without leaving the section', async () => {
    const { getAgentUsage } = setup(new ApiError(500, 'unknown'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load usage.');
    expect(screen.getByRole('heading', { name: 'Usage, last 30 days' })).toBeVisible();
    getAgentUsage.mockResolvedValue(usage([model('gpt-5')]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getAgentUsage).toHaveBeenCalledTimes(2);
  });

  it('keeps the rest of the panel working when the usage request fails', async () => {
    const getAgentUsage = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    render(
      <>
        <button type="button">Other control</button>
        <AgentUsageSection
          api={{ getAgentUsage }}
          agent={{ id: 'A1' }}
          onUnauthorized={jest.fn()}
        />
      </>,
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load usage.');
    expect(within(alert.parentElement as HTMLElement).getByRole('button')).toHaveTextContent(
      'Retry',
    );
    expect(screen.getByRole('button', { name: 'Other control' })).toBeEnabled();
  });

  it('signs out when the session ended', async () => {
    const { onUnauthorized } = setup(new ApiError(401, 'unauthorized'));
    await screen.findByRole('alert');
    expect(onUnauthorized).toHaveBeenCalled();
  });

  it('makes the scrolling table reachable by keyboard', async () => {
    setup(usage([model('gpt-5')]));
    const region = await screen.findByRole('region', { name: 'Usage by model' });
    expect(region).toHaveAttribute('tabindex', '0');
  });
});

describe('AgentUsageSection refresh', () => {
  function setupStream() {
    let handlers: StreamHandlers | undefined;
    const close = jest.fn();
    const stream: StreamFactory = (given) => {
      handlers = given;
      return close;
    };
    const emit = (item: {
      type: string;
      agent_id?: string | null;
      task_id?: string | null;
      payload?: Record<string, unknown>;
    }) => act(() => handlers?.onEvent({ id: 'E', payload: {}, ...item } as ThreadItem));
    const getAgentUsage = jest.fn().mockResolvedValue(usage([model('gpt-5')]));
    const view = render(
      <AgentUsageSection
        api={{ getAgentUsage }}
        agent={{ id: 'A1' }}
        stream={stream}
        onUnauthorized={jest.fn()}
      />,
    );
    return { getAgentUsage, emit, close, view };
  }

  /** task.completed as the runtime writes it: agent_id NULL, the agent known only via task_id. */
  const completed = (taskId: string) => ({
    type: 'task.completed',
    agent_id: null,
    task_id: taskId,
    payload: { taskId, threadId: 'TH1', replyEventId: 'R1' },
  });

  /** task.failed as the runtime writes it: agent_id NULL, the owner in payload.agentId. */
  const failed = (taskId: string, agentId: string) => ({
    type: 'task.failed',
    agent_id: null,
    task_id: taskId,
    payload: { taskId, threadId: 'TH1', agentId, error: 'boom', code: 'internal' },
  });

  it('does not fetch on a model call alone', async () => {
    const { getAgentUsage, emit } = setupStream();
    await screen.findByRole('table');
    emit({ type: 'step.model_call', agent_id: 'A1', task_id: 'T1' });
    emit({ type: 'step.model_call', agent_id: 'A1', task_id: 'T1' });
    expect(getAgentUsage).toHaveBeenCalledTimes(1);
  });

  it('fetches once when a task of this agent completes, keeping the shown rows', async () => {
    const { getAgentUsage, emit } = setupStream();
    await screen.findByRole('table');
    getAgentUsage.mockResolvedValue(usage([model('gpt-5', { calls: 7 })]));
    emit({ type: 'step.model_call', agent_id: 'A1', task_id: 'T1' });
    expect(getAgentUsage).toHaveBeenCalledTimes(1);
    emit(completed('T1'));
    expect(screen.getByRole('table')).toBeInTheDocument();
    await waitFor(() =>
      expect(within(screen.getByRole('table')).getAllByRole('row')[1]).toHaveTextContent('7'),
    );
    emit(completed('T1'));
    expect(getAgentUsage).toHaveBeenCalledTimes(2);
  });

  it('fetches once when a task of this agent fails', async () => {
    const { getAgentUsage, emit } = setupStream();
    await screen.findByRole('table');
    emit({ type: 'step.model_call', agent_id: 'A1', task_id: 'T9' });
    expect(getAgentUsage).toHaveBeenCalledTimes(1);
    emit(failed('T9', 'A1'));
    expect(getAgentUsage).toHaveBeenCalledTimes(2);
    emit(failed('T8', 'A1'));
    expect(getAgentUsage).toHaveBeenCalledTimes(3);
  });

  it('ignores other agents and other events', async () => {
    const { getAgentUsage, emit } = setupStream();
    await screen.findByRole('table');
    emit({ type: 'step.model_call', agent_id: 'A2', task_id: 'T2' });
    emit(completed('T2'));
    emit(failed('T3', 'A2'));
    emit({ type: 'agent.reply', agent_id: 'A1', task_id: 'T1' });
    emit(completed('T1'));
    expect(getAgentUsage).toHaveBeenCalledTimes(1);
  });

  it('forgets the oldest task ids beyond the cap', async () => {
    const { getAgentUsage, emit } = setupStream();
    await screen.findByRole('table');
    for (let i = 0; i <= MAX_TRACKED_TASKS; i += 1) {
      emit({ type: 'step.model_call', agent_id: 'A1', task_id: `T${i}` });
    }
    emit(completed('T0'));
    expect(getAgentUsage).toHaveBeenCalledTimes(1);
    emit(completed(`T${MAX_TRACKED_TASKS}`));
    expect(getAgentUsage).toHaveBeenCalledTimes(2);
  });

  it('stops listening when it unmounts', async () => {
    const { close, view } = setupStream();
    await screen.findByRole('table');
    view.unmount();
    expect(close).toHaveBeenCalled();
  });
});
