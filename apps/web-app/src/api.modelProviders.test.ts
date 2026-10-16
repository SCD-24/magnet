import { createApi } from './api';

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

describe('model providers api', () => {
  it('lists providers with GET', async () => {
    reply(200, { providers: [] });
    await expect(api.listModelProviders()).resolves.toEqual({ providers: [] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/model-providers');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('puts the api key in the body', async () => {
    reply(200, { provider: 'openai' });
    await api.putProviderApiKey('openai', 'sk-1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/model-providers/openai/api-key');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ apiKey: 'sk-1' });
  });

  it('starts and completes a subscription with POST', async () => {
    reply(200, { authorizeUrl: 'https://x' });
    reply(200, { provider: 'anthropic' });
    await api.startProviderSubscription('anthropic');
    await api.completeProviderSubscription('anthropic', 'code#1');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://api/v1/model-providers/anthropic/subscription/start',
    );
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(fetchMock.mock.calls[1][0]).toBe(
      'http://api/v1/model-providers/anthropic/subscription/complete',
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ code: 'code#1' });
  });

  it('disconnects with DELETE and tolerates 204', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204, json: async () => Promise.reject() });
    await expect(api.disconnectProvider('openrouter')).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/model-providers/openrouter');
    expect(init.method).toBe('DELETE');
  });

  it.each([
    [400, 'invalid_api_key', 'validation'],
    [409, 'link_expired', 'conflict'],
    [503, 'unavailable', 'unknown'],
  ])('keeps the server error code for %i %s', async (status, error, code) => {
    reply(status, { error });
    const failure = await api.putProviderApiKey('openai', 'k').catch((e: unknown) => e);
    expect(failure).toMatchObject({ status, code, reason: error });
  });
});
