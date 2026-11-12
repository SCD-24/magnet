import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError, createApi, type ModelProviderStatus } from './api';
import { readyFromRows, useModelProviders } from './settings/useModelProviders';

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

const ROW: ModelProviderStatus = {
  provider: 'anthropic',
  connected: true,
  authKind: 'api_key',
  keyHint: 'k9x2',
  status: 'active',
  connectedAt: '1970-01-01T00:00:00.000Z',
  hasApiKey: true,
  hasSubscription: true,
  authMode: 'api_key',
  subscriptionAvailable: true,
};

describe('model provider auth mode api', () => {
  it('puts the auth mode with the bearer token', async () => {
    reply(200, { ...ROW, authMode: 'subscription' });
    await api.setAuthMode('anthropic', 'subscription');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/model-providers/anthropic/auth-mode');
    expect(init.method).toBe('PUT');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({ authMode: 'subscription' });
  });
});

describe('useModelProviders setAuthMode', () => {
  function mount(setAuthMode: jest.Mock, rows: ModelProviderStatus[][]) {
    const list = jest.fn();
    rows.forEach((providers) => list.mockResolvedValueOnce({ providers }));
    const fake = { listModelProviders: list, setAuthMode };
    const onChanged = jest.fn();
    const onUnauthorized = jest.fn();
    const hook = renderHook(() => useModelProviders(fake as never, onUnauthorized, onChanged));
    return { hook, onChanged };
  }

  it('reloads the rows so the new mode shows', async () => {
    const next = { ...ROW, authMode: 'subscription' as const };
    const setAuthMode = jest.fn().mockResolvedValue(next);
    const { hook } = mount(setAuthMode, [[ROW], [next]]);
    await waitFor(() => expect(hook.result.current.rows).toEqual([ROW]));
    let ok = false;
    await act(async () => {
      ok = await hook.result.current.setAuthMode('anthropic', 'subscription');
    });
    expect(ok).toBe(true);
    expect(setAuthMode).toHaveBeenCalledWith('anthropic', 'subscription');
    expect(hook.result.current.rows).toEqual([next]);
  });

  it('keeps the old mode and shows the error on a 409', async () => {
    const setAuthMode = jest
      .fn()
      .mockRejectedValue(new ApiError(409, 'conflict', 'subscription_unavailable'));
    const { hook, onChanged } = mount(setAuthMode, [[ROW]]);
    await waitFor(() => expect(hook.result.current.rows).toEqual([ROW]));
    let ok = true;
    await act(async () => {
      ok = await hook.result.current.setAuthMode('anthropic', 'subscription');
    });
    expect(ok).toBe(false);
    expect(hook.result.current.rows).toEqual([ROW]);
    expect(hook.result.current.errors.anthropic).toBe(
      'Subscription sign-in is not available for this provider.',
    );
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe('readyFromRows', () => {
  it.each([
    ['active status', { status: 'active' as const, hasApiKey: false }, true],
    ['needs_reauth with a key', { status: 'needs_reauth' as const, hasApiKey: true }, true],
    ['needs_reauth without a key', { status: 'needs_reauth' as const, hasApiKey: false }, false],
  ])('%s', (_name, over, expected) => {
    expect(readyFromRows([{ ...ROW, ...over }])).toBe(expected);
  });

  it('is undefined when the rows are unknown', () => {
    expect(readyFromRows(null)).toBeUndefined();
  });
});
