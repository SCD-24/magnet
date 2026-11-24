import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentBudgetDefault } from '@magnet/api-contract';
import { BudgetConflictError } from '../agentsApi';
import { AgentBudgetDefaultSettings } from './AgentBudgetDefaultSettings';

const DEPLOYMENT = { daily_usd_micros: 5_000_000, monthly_usd_micros: null };
const UNSAVED: AgentBudgetDefault = {
  daily_usd_micros: null,
  monthly_usd_micros: null,
  version: 0,
  saved: false,
  deployment: DEPLOYMENT,
};
const SAVED: AgentBudgetDefault = {
  daily_usd_micros: 2_500_000,
  monthly_usd_micros: 20_000_000,
  version: 3,
  saved: true,
  deployment: DEPLOYMENT,
};

function setup(initial: AgentBudgetDefault = UNSAVED) {
  const api = {
    getAgentBudgetDefault: jest.fn().mockResolvedValue(initial),
    putAgentBudgetDefault: jest.fn(),
    deleteAgentBudgetDefault: jest.fn().mockResolvedValue(undefined),
  };
  const onUnauthorized = jest.fn();
  render(<AgentBudgetDefaultSettings api={api as never} onUnauthorized={onUnauthorized} />);
  return { api, onUnauthorized };
}

const daily = () => screen.findByLabelText('Daily limit in dollars');
const monthly = () => screen.getByLabelText('Monthly limit in dollars');
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save default budget' }));

describe('AgentBudgetDefaultSettings', () => {
  it('shows the server default and says it applies when nothing is saved', async () => {
    setup();
    expect(
      await screen.findByText('Server default: $5.00 per day, No limit per month.'),
    ).toBeVisible();
    expect(screen.getByText(/server default applies/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Use server default' })).toBeNull();
  });

  it('saves dollars as micro-dollars with the version it saw', async () => {
    const { api } = setup();
    api.putAgentBudgetDefault.mockResolvedValue({ ...SAVED, daily_usd_micros: 1_250_000 });
    fireEvent.change(await daily(), { target: { value: '1.25' } });
    fireEvent.click(
      screen.getByLabelText('Limit', { selector: 'input[name="agent-budget-monthly-mode"]' }),
    );
    fireEvent.change(monthly(), { target: { value: '30' } });
    save();
    await screen.findByText('Default budget saved.');
    expect(api.putAgentBudgetDefault).toHaveBeenCalledWith({
      daily_usd_micros: 1_250_000,
      monthly_usd_micros: 30_000_000,
      expected_version: 0,
    });
    expect(screen.getByText(/Your default: \$1\.25 per day/)).toBeVisible();
  });

  it('sends null for a period set to No limit', async () => {
    const { api } = setup(SAVED);
    api.putAgentBudgetDefault.mockResolvedValue(SAVED);
    await daily();
    const noLimit = screen.getAllByLabelText('No limit', { selector: 'input[type="radio"]' });
    fireEvent.click(noLimit[0]);
    expect(monthly()).toBeEnabled();
    expect(screen.getByLabelText('Daily limit in dollars')).toBeDisabled();
    save();
    await waitFor(() => expect(api.putAgentBudgetDefault).toHaveBeenCalled());
    expect(api.putAgentBudgetDefault).toHaveBeenCalledWith({
      daily_usd_micros: null,
      monthly_usd_micros: 20_000_000,
      expected_version: 3,
    });
  });

  it('refuses invalid amounts without calling the API', async () => {
    const { api } = setup(SAVED);
    fireEvent.change(await daily(), { target: { value: 'abc' } });
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Use a number of dollars');
    expect(daily()).resolves.toHaveAttribute('aria-invalid', 'true');
    expect(api.putAgentBudgetDefault).not.toHaveBeenCalled();
  });

  it('resets to the server default with DELETE', async () => {
    const { api } = setup(SAVED);
    api.getAgentBudgetDefault.mockResolvedValueOnce(UNSAVED);
    fireEvent.click(await screen.findByRole('button', { name: 'Use server default' }));
    await screen.findByText('Now using the server default.');
    expect(api.deleteAgentBudgetDefault).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/server default applies/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Use server default' })).toBeNull();
  });

  it('on 409 shows the current value and asks to retry', async () => {
    const { api } = setup();
    const current = { ...SAVED, daily_usd_micros: 9_000_000, version: 4 };
    api.putAgentBudgetDefault.mockRejectedValue(new BudgetConflictError(current));
    fireEvent.change(await daily(), { target: { value: '1' } });
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Check it and save again');
    expect(screen.getByText(/Your default: \$9\.00 per day/)).toBeVisible();
    expect(screen.getByLabelText('Daily limit in dollars')).toHaveValue('9');
  });

  it('shows a load failure', async () => {
    const { api } = setup();
    api.getAgentBudgetDefault.mockRejectedValue(new Error('down'));
    render(<AgentBudgetDefaultSettings api={api as never} onUnauthorized={jest.fn()} />);
    expect(await screen.findByText('Could not load the default budget.')).toBeVisible();
  });
});
