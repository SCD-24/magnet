import { ApiError } from './api';
import { accountErasureApi } from './accountErasureApi';

const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' };
const api = accountErasureApi(config);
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

describe('account erasure client', () => {
  it('GETs the request and maps the grace date', async () => {
    reply(200, { id: 'R1', state: 'pending', grace_until: '2026-12-20T10:00:00.000Z' });
    await expect(api.getStatus()).resolves.toEqual({
      state: 'pending',
      graceUntil: '2026-12-20T10:00:00.000Z',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/account/erasure');
    expect(init.method).toBe('GET');
  });

  it('reads "none" with no grace date', async () => {
    reply(200, { state: 'none', id: null, grace_until: null });
    await expect(api.getStatus()).resolves.toEqual({ state: 'none', graceUntil: null });
  });

  it('DELETEs to cancel and sends no body', async () => {
    reply(200, { id: 'R1', state: 'cancelled' });
    await api.cancel();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/account/erasure');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
  });

  it('rejects a cancel that needs a fresh sign-in with step_up_required', async () => {
    reply(403, { code: 'step_up_required' });
    await expect(api.cancel()).rejects.toMatchObject({ code: 'step_up_required' });
  });

  it('rejects a cancel with nothing pending as a 404 ApiError', async () => {
    reply(404, { code: 'no_pending_request' });
    await expect(api.cancel()).rejects.toBeInstanceOf(ApiError);
    reply(404, { code: 'no_pending_request' });
    await expect(api.cancel()).rejects.toMatchObject({ status: 404 });
  });
});
