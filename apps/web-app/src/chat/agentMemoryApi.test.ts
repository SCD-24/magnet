import { ApiError, createApi } from '../api';
import { agentMemoryApi } from './agentMemoryApi';

const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' };
const api = agentMemoryApi(config);
const MEMORY = {
  id: '01J0000000000000000000000M',
  kind: 'fact',
  content: 'likes tea',
  trust: 'trusted',
  source: 'user',
  version: 1,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
} as const;
const fetchMock = jest.fn();
const realFetch = globalThis.fetch;

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('agentMemoryApi', () => {
  it('reads one page with limit and pageToken', async () => {
    reply(200, { items: [MEMORY], nextPageToken: 'n2' });
    await expect(api.list('a/1', { limit: 20, pageToken: 'n1' })).resolves.toEqual({
      items: [MEMORY],
      nextPageToken: 'n2',
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://api/v1/agents/a%2F1/memories?limit=20&pageToken=n1',
    );
  });

  it('creates and deletes', async () => {
    reply(201, MEMORY);
    await api.create('a1', { kind: 'fact', content: 'likes tea' });
    reply(204, undefined);
    await api.remove('a1', MEMORY.id);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      ['http://api/v1/agents/a1/memories', 'POST', '{"kind":"fact","content":"likes tea"}'],
      [`http://api/v1/agents/a1/memories/${MEMORY.id}`, 'DELETE', undefined],
    ]);
  });

  it('refuses a blank memory without calling, and rejects server errors', async () => {
    await expect(api.create('a1', { kind: 'fact', content: ' ' })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    reply(503, { code: 'memory_unavailable', message: 'x' });
    await expect(api.list('a1')).rejects.toBeInstanceOf(ApiError);
  });

  it('is part of the app client, with the brain mode calls', () => {
    const app = createApi(config);
    expect(app.memories).toBeDefined();
    expect(app.brain?.setAgentMode).toBeDefined();
  });
});
