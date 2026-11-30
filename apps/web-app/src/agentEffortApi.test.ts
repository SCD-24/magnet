import { ApiError } from './api';
import { agentEffortApi } from './agentEffortApi';
import { ProfileConflictError } from './agentsApi';

const fetchMock = jest.fn();
const api = agentEffortApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://i',
  getToken: () => 'tok',
});

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

const AGENT = {
  id: 'A1',
  handle: 'atlas',
  status: 'active',
  title: 'atlas',
  description: '',
  instructions: '',
  modelClass: 'coordinator',
  version: 4,
  model_provider: 'anthropic',
  model_id: 'claude-x',
};

describe('putAgentEffort', () => {
  it('sends the effort with the expected version and returns the saved agent', async () => {
    reply(200, { ...AGENT, effort: 'high' });
    await expect(api.putAgentEffort('A1', 'high', 3)).resolves.toEqual({
      ...AGENT,
      effort: 'high',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect([url, init.method, JSON.parse(init.body as string)]).toEqual([
      'http://api/v1/agents/A1/effort',
      'PUT',
      { effort: 'high', expected_version: 3 },
    ]);
  });

  it('clears the effort with null, and keeps an agent whose effort is omitted', async () => {
    reply(200, AGENT);
    await expect(api.putAgentEffort('A1', null, 3)).resolves.toEqual(AGENT);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      effort: null,
      expected_version: 3,
    });
  });

  it('rejects a stale version with the current agent', async () => {
    const current = { ...AGENT, version: 5, effort: 'low' };
    reply(409, { code: 'version_conflict', message: 'stale', agent: current });
    const error = await api.putAgentEffort('A1', 'high', 3).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProfileConflictError);
    expect(error).toMatchObject({ agent: current });
  });

  it('rejects a model without effort support with reason effort_unsupported', async () => {
    reply(422, { code: 'effort_unsupported', message: 'no effort' });
    const error = await api.putAgentEffort('A1', 'medium', 3).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 422, reason: 'effort_unsupported' });
  });

  it('refuses an effort outside the levels without calling the API', async () => {
    await expect(api.putAgentEffort('A1', 'max' as unknown as 'high', 3)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
