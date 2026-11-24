import { ApiError } from './api';
import { agentsApi, BudgetConflictError } from './agentsApi';

const fetchMock = jest.fn();
const api = agentsApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

function lastCall(): { url: string; method?: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  const body = init.body === undefined ? undefined : JSON.parse(init.body as string);
  return { url, method: init.method, body };
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

const LIMITS = { daily_usd_micros: 5_000_000, monthly_usd_micros: null };

const BUDGET = {
  ...LIMITS,
  source: 'agent',
  effective: LIMITS,
  timezone: 'UTC',
  version: 3,
  spent_today_usd_micros: 1_200_000,
  spent_month_usd_micros: 9_000_000,
  estimated_today_usd_micros: 0,
  estimated_month_usd_micros: 0,
  cost_complete: true,
};

const DEFAULT = {
  ...LIMITS,
  version: 2,
  saved: true,
  deployment: { daily_usd_micros: null, monthly_usd_micros: null },
};

const PUT = { ...LIMITS, timezone: 'UTC', expected_version: 3 };
const PUT_DEFAULT = { ...LIMITS, expected_version: 2 };

describe('agent budget', () => {
  it('GETs the budget of the agent and parses it', async () => {
    reply(200, BUDGET);
    await expect(api.getAgentBudget('a/1')).resolves.toEqual(BUDGET);
    expect(lastCall()).toMatchObject({ url: 'http://api/v1/agents/a%2F1/budget', method: 'GET' });
  });

  it('PUTs the limits and resolves the saved budget', async () => {
    reply(200, { ...BUDGET, version: 4 });
    await expect(api.putAgentBudget('A1', PUT)).resolves.toMatchObject({ version: 4 });
    expect(lastCall()).toEqual({ url: 'http://api/v1/agents/A1/budget', method: 'PUT', body: PUT });
  });

  it('maps 409 version_conflict to a BudgetConflictError with the current budget', async () => {
    const current = { ...BUDGET, version: 5, daily_usd_micros: 1_000_000 };
    reply(409, { code: 'version_conflict', message: 'stale', budget: current });
    const err: unknown = await api.putAgentBudget('A1', PUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetConflictError);
    expect((err as BudgetConflictError<unknown>).budget).toEqual(current);
  });

  it('keeps any other refusal as an ApiError', async () => {
    reply(400, { code: 'invalid_request' });
    await expect(api.putAgentBudget('A1', PUT)).rejects.toBeInstanceOf(ApiError);
  });

  it('rejects a body that breaks the contract without calling the API', async () => {
    await expect(api.putAgentBudget('A1', { ...PUT, daily_usd_micros: -1 })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('DELETEs the budget so the default applies again', async () => {
    reply(204, undefined);
    await expect(api.deleteAgentBudget('A1')).resolves.toBeUndefined();
    expect(lastCall()).toMatchObject({ url: 'http://api/v1/agents/A1/budget', method: 'DELETE' });
  });
});

describe('agent budget default', () => {
  const DEFAULT_URL = 'http://api/v1/me/agent-budget-default';

  it('GETs the default and parses it', async () => {
    reply(200, DEFAULT);
    await expect(api.getAgentBudgetDefault()).resolves.toEqual(DEFAULT);
    expect(lastCall()).toMatchObject({ url: DEFAULT_URL, method: 'GET' });
  });

  it('PUTs the default and resolves the saved one', async () => {
    reply(200, { ...DEFAULT, version: 3 });
    await expect(api.putAgentBudgetDefault(PUT_DEFAULT)).resolves.toMatchObject({ version: 3 });
    expect(lastCall()).toEqual({ url: DEFAULT_URL, method: 'PUT', body: PUT_DEFAULT });
  });

  it('maps 409 version_conflict to a BudgetConflictError with the current default', async () => {
    const current = { ...DEFAULT, version: 7 };
    reply(409, { code: 'version_conflict', message: 'stale', budget: current });
    const err: unknown = await api.putAgentBudgetDefault(PUT_DEFAULT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetConflictError);
    expect((err as BudgetConflictError<unknown>).budget).toEqual(current);
  });

  it('DELETEs the saved default', async () => {
    reply(204, undefined);
    await expect(api.deleteAgentBudgetDefault()).resolves.toBeUndefined();
    expect(lastCall()).toMatchObject({ url: DEFAULT_URL, method: 'DELETE' });
  });
});
