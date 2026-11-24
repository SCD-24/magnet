import type { AgentBudget } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { BudgetConflictError } from '../agentsApi';
import { AgentBudgetSection } from './AgentBudgetSection';

const USD = 1_000_000;

function budget(extra: Partial<AgentBudget> = {}): AgentBudget {
  const limits = { daily_usd_micros: 5 * USD, monthly_usd_micros: 100 * USD };
  return {
    ...limits,
    source: 'agent',
    effective: limits,
    timezone: 'Europe/Berlin',
    version: 3,
    spent_today_usd_micros: 1_250_000,
    spent_month_usd_micros: 42 * USD,
    estimated_today_usd_micros: 0,
    estimated_month_usd_micros: 0,
    cost_complete: true,
    ...extra,
  };
}

/** A budget whose limits come from a default: the agent has none of its own. */
function inherited(source: AgentBudget['source'], daily: number | null): AgentBudget {
  const effective = { daily_usd_micros: daily, monthly_usd_micros: null };
  const own = { daily_usd_micros: null, monthly_usd_micros: null };
  return budget({ ...own, source, effective, version: 0 });
}

function stat(label: string): string | null | undefined {
  const list = document.querySelector('.usage-totals') as HTMLElement;
  return within(list).getByText(label).nextElementSibling?.textContent;
}

async function setup(first: AgentBudget | Error) {
  const api = {
    getAgentBudget: jest.fn(),
    putAgentBudget: jest.fn(),
    deleteAgentBudget: jest.fn().mockResolvedValue(undefined),
  };
  if (first instanceof Error) api.getAgentBudget.mockRejectedValueOnce(first);
  else api.getAgentBudget.mockResolvedValueOnce(first);
  const onUnauthorized = jest.fn();
  render(<AgentBudgetSection api={api} agent={{ id: 'A1' }} onUnauthorized={onUnauthorized} />);
  expect(screen.getByRole('status')).toHaveTextContent('Loading spend limits');
  await act(async () => undefined);
  return { api, onUnauthorized };
}

async function click(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

function type(label: string, value: string): void {
  fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } });
}

describe('AgentBudgetSection display', () => {
  it("shows the agent's own limits and what it spent", async () => {
    const { api } = await setup(budget());
    expect(api.getAgentBudget).toHaveBeenCalledWith('A1');
    expect(screen.getByRole('heading', { name: 'Spend limits' })).toBeVisible();
    expect(stat('Daily limit')).toBe('$5.00');
    expect(stat('Monthly limit')).toBe('$100.00');
    expect(stat('Limits from')).toBe('Set for this agent');
    expect(stat('Spent today')).toBe('$1.25');
    expect(stat('Spent this month')).toBe('$42.00');
    expect(screen.getByRole('button', { name: 'Use default' })).toBeEnabled();
  });

  it.each([
    ['user_default', 'Your default', 2 * USD, '$2.00'],
    ['deployment_default', 'Server default', 10 * USD, '$10.00'],
    ['none', 'No limit', null, 'No limit'],
  ] as const)('shows %s as "%s" without Use default', async (source, text, daily, shown) => {
    await setup(inherited(source, daily));
    expect(stat('Limits from')).toBe(text);
    expect(stat('Daily limit')).toBe(shown);
    expect(stat('Monthly limit')).toBe('No limit');
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
  });

  it('marks spend as a floor when some cost is unknown', async () => {
    await setup(budget({ cost_complete: false, spent_today_usd_micros: 0 }));
    expect(stat('Spent today')).toBe('$0.00');
    expect(stat('Spent this month')).toBe('at least $42.00');
  });

  it('shows a load failure with a Retry that loads again', async () => {
    const { api } = await setup(new Error('down'));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load spend limits.');
    api.getAgentBudget.mockResolvedValueOnce(budget());
    await click('Retry');
    expect(stat('Daily limit')).toBe('$5.00');
  });

  it('reports an unauthorized load', async () => {
    const { onUnauthorized } = await setup(new ApiError(401, 'unauthorized'));
    expect(onUnauthorized).toHaveBeenCalled();
  });
});

describe('AgentBudgetSection editing', () => {
  it('saves new limits in micro-dollars with the version and timezone it read', async () => {
    const { api } = await setup(inherited('user_default', 2 * USD));
    await click('Edit limits');
    expect(screen.getByRole('textbox', { name: 'Daily limit (USD)' })).toHaveValue('2');
    expect(screen.getByRole('checkbox', { name: 'No monthly limit' })).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Monthly limit (USD)' })).toBeDisabled();
    type('Daily limit (USD)', '7.5');
    fireEvent.click(screen.getByRole('checkbox', { name: 'No monthly limit' }));
    type('Monthly limit (USD)', '120');
    api.putAgentBudget.mockResolvedValueOnce(budget({ daily_usd_micros: 7_500_000, version: 1 }));
    await click('Save limits');
    expect(api.putAgentBudget).toHaveBeenCalledWith('A1', {
      daily_usd_micros: 7_500_000,
      monthly_usd_micros: 120 * USD,
      timezone: 'Europe/Berlin',
      expected_version: 0,
    });
    expect(screen.queryByRole('form', { name: 'Edit spend limits' })).not.toBeInTheDocument();
    expect(stat('Limits from')).toBe('Set for this agent');
  });

  it('keeps a default saved with six decimals as typed and saves it back', async () => {
    const { api } = await setup(inherited('user_default', 4_200));
    await click('Edit limits');
    expect(screen.getByRole('textbox', { name: 'Daily limit (USD)' })).toHaveValue('0.0042');
    api.putAgentBudget.mockResolvedValueOnce(budget());
    await click('Save limits');
    expect(api.putAgentBudget).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ daily_usd_micros: 4_200 }),
    );
  });

  it('saves No limit as null for that period', async () => {
    const { api } = await setup(budget());
    await click('Edit limits');
    fireEvent.click(screen.getByRole('checkbox', { name: 'No daily limit' }));
    api.putAgentBudget.mockResolvedValueOnce(budget());
    await click('Save limits');
    expect(api.putAgentBudget).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ daily_usd_micros: null, monthly_usd_micros: 100 * USD }),
    );
  });

  it.each(['', 'abc', '0', '-5', '1e3', 'NaN', '9007199254740993'])(
    'refuses %p without saving',
    async (value) => {
      const { api } = await setup(budget());
      await click('Edit limits');
      type('Daily limit (USD)', value);
      await click('Save limits');
      expect(api.putAgentBudget).not.toHaveBeenCalled();
      const input = screen.getByRole('textbox', { name: 'Daily limit (USD)' });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveAccessibleDescription(/\S/);
    },
  );

  it('Cancel closes the editor without saving', async () => {
    const { api } = await setup(budget());
    await click('Edit limits');
    await click('Cancel');
    expect(screen.getByRole('button', { name: 'Edit limits' })).toBeVisible();
    expect(api.putAgentBudget).not.toHaveBeenCalled();
  });

  it('shows the current limits on a 409 and saves again with their version', async () => {
    const { api } = await setup(budget());
    await click('Edit limits');
    type('Daily limit (USD)', '6');
    const current = budget({ effective: { daily_usd_micros: 9 * USD, monthly_usd_micros: null } });
    api.putAgentBudget.mockRejectedValueOnce(new BudgetConflictError({ ...current, version: 8 }));
    await click('Save limits');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'changed elsewhere and are now $9.00 a day and No limit a month. Check your values and save again.',
    );
    expect(stat('Daily limit')).toBe('$9.00');
    expect(screen.getByRole('textbox', { name: 'Daily limit (USD)' })).toHaveValue('6');
    api.putAgentBudget.mockResolvedValueOnce(budget());
    await click('Save limits');
    expect(api.putAgentBudget).toHaveBeenLastCalledWith(
      'A1',
      expect.objectContaining({ daily_usd_micros: 6 * USD, expected_version: 8 }),
    );
  });

  it('shows a save failure and keeps the editor open', async () => {
    const { api } = await setup(budget());
    await click('Edit limits');
    api.putAgentBudget.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    await click('Save limits');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save the spend limits.');
    expect(screen.getByRole('button', { name: 'Save limits' })).toBeEnabled();
  });
});

describe('AgentBudgetSection Use default', () => {
  it('removes the agent limits and shows the default that now applies', async () => {
    const { api } = await setup(budget());
    api.getAgentBudget.mockResolvedValueOnce(inherited('user_default', 2 * USD));
    await click('Use default');
    expect(api.deleteAgentBudget).toHaveBeenCalledWith('A1');
    expect(stat('Limits from')).toBe('Your default');
    expect(stat('Daily limit')).toBe('$2.00');
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
  });

  it('shows a failed reset', async () => {
    const { api } = await setup(budget());
    api.deleteAgentBudget.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    await click('Use default');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not switch to the default limits.');
    expect(stat('Limits from')).toBe('Set for this agent');
  });
});
