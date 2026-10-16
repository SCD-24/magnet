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

describe('channels api', () => {
  it('lists identities with paging', async () => {
    reply(200, { identities: [], nextPageToken: '' });
    await api.listChannelIdentities({ pageToken: 'p', pageSize: 5 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/channel-identities?pageToken=p&pageSize=5');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('previews and confirms with the code in the body', async () => {
    reply(200, { kind: 'slack', display: 'd', address: 'a' });
    reply(200, { identity: null });
    await api.previewChannelLink('ABCD2345');
    await api.confirmChannelLink('ABCD2345');
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/channel-links/preview');
    expect(fetchMock.mock.calls[1][0]).toBe('http://api/v1/channel-links/confirm');
    expect(fetchMock.mock.calls[1][1].method).toBe('POST');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ code: 'ABCD2345' });
  });

  it('maps a 401 step_up_required on confirm to step_up_required', async () => {
    reply(401, { code: 'step_up_required', message: 'm' });
    const error = await api.confirmChannelLink('ABCD2345').catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 401, code: 'step_up_required' });
  });

  it('unlinks with DELETE and sets the default with POST', async () => {
    reply(200, { ok: true });
    reply(200, { ok: true });
    await api.unlinkChannelIdentity('I 1');
    await api.setDefaultChannelIdentity('I1');
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/channel-identities/I%201');
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');
    expect(fetchMock.mock.calls[1][0]).toBe('http://api/v1/channel-identities/I1/default');
    expect(fetchMock.mock.calls[1][1].method).toBe('POST');
  });

  it('gets and puts notification prefs', async () => {
    const prefs = { quietStartMin: null, quietEndMin: null, timezone: 'UTC', batchWindowSecs: 300 };
    reply(200, prefs);
    reply(200, prefs);
    await api.getNotificationPrefs('A1');
    await api.putNotificationPrefs('A1', prefs);
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/agents/A1/notification-prefs');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('http://api/v1/agents/A1/notification-prefs');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual(prefs);
  });

  it('maps 404 and 400 on prefs', async () => {
    reply(404, { code: 'not_found', message: 'm' });
    reply(400, { code: 'invalid_prefs', message: 'm' });
    const missing = await api.getNotificationPrefs('X').catch((e: unknown) => e);
    const prefs = { quietStartMin: null, quietEndMin: null, timezone: 'UTC', batchWindowSecs: 1 };
    const bad = await api.putNotificationPrefs('X', prefs).catch((e: unknown) => e);
    expect(missing).toMatchObject({ code: 'not_found' });
    expect(bad).toMatchObject({ code: 'validation' });
  });
});
