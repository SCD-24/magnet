import { agentsApi } from './agentsApi';

const fetchMock = jest.fn();
const api = agentsApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('renameAgentHandle', () => {
  const RENAMED = {
    id: 'A1',
    handle: 'atlas2',
    status: 'active',
    title: 'atlas',
    description: '',
    instructions: '',
    modelClass: 'coordinator',
    version: 3,
    model_provider: null,
    model_id: null,
  };

  it('PUTs the handle to the agent handle route and returns the agent', async () => {
    reply(200, RENAMED);
    await expect(api.renameAgentHandle('a/1', 'atlas2')).resolves.toEqual(RENAMED);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1/handle');
    expect(init.method).toBe('PUT');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual({ handle: '@atlas2' });
  });

  it('keeps handle_taken as an ApiError reason', async () => {
    reply(409, { code: 'handle_taken' });
    await expect(api.renameAgentHandle('A1', 'bolt')).rejects.toMatchObject({
      status: 409,
      reason: 'handle_taken',
    });
  });

  it('rejects a handle that breaks the contract without calling the API', async () => {
    await expect(api.renameAgentHandle('A1', 'no')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
