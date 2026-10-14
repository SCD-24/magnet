import { ApiError, createApi, describeApiError } from './api';

const fetchMock = jest.fn();

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

const api = createApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://ingest',
  getToken: () => 'tok',
});

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('api', () => {
  it('sends the bearer token on getMe', async () => {
    const me = { userId: 'u', username: 'n', defaultAgentId: null };
    reply(200, me);
    await expect(api.getMe()).resolves.toEqual(me);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/me');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('builds query strings for agents and thread events', async () => {
    reply(200, { agents: [], nextPageToken: null });
    reply(200, { events: [], nextAfter: null });
    await api.listAgents({ pageToken: 'p', limit: 10 });
    await api.getThreadEvents('T1', { after: 'E1' });
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/agents?pageToken=p&limit=10');
    expect(fetchMock.mock.calls[1][0]).toBe('http://api/v1/threads/T1/events?after=E1');
  });

  it('posts messages to event-ingestion as JSON', async () => {
    reply(202, { eventId: 'E' });
    await api.postMessage({ threadId: 'T', text: 'hi', targetAgentId: 'A' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://ingest/v1/messages');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({ threadId: 'T', text: 'hi', targetAgentId: 'A' });
  });

  it.each([
    [401, {}, 'unauthorized'],
    [403, { error: 'user_not_provisioned' }, 'not_provisioned'],
    [403, { error: 'other' }, 'unknown'],
    [400, { error: 'invalid_body' }, 'validation'],
    [413, { error: 'payload_too_large' }, 'too_large'],
    [500, {}, 'unknown'],
  ])('maps status %i %j to %s', async (status, body, code) => {
    reply(status, body);
    const error = await api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, code });
    expect(describeApiError(error)).not.toBe('');
  });

  it('rejects without a token and does not call fetch', async () => {
    const anon = createApi({ apiUrl: 'a', ingestionUrl: 'b', getToken: () => null });
    await expect(anon.getMe()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
