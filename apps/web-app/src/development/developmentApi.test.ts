import { ApiError } from '../api';
import { developmentApi } from './developmentApi';

const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const TOKEN = 'tok';
const BASE = 'https://api.example.org';
const VIEW = { values: { require_gate: { value: true, source: 'user' } } };
const BODY = { set: { require_gate: true } };

const fetchMock = jest.fn();

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });
}

const api = developmentApi({
  apiUrl: BASE,
  ingestionUrl: 'https://ingest.example.org',
  getToken: () => TOKEN,
});

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('developmentApi', () => {
  it('GETs the user settings', async () => {
    reply(HTTP_OK, VIEW);
    await expect(api.get()).resolves.toEqual(VIEW);
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method]).toEqual([`${BASE}/v1/me/development`, 'GET']);
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('PUTs the body to the user route', async () => {
    reply(HTTP_OK, VIEW);
    await expect(api.put(BODY)).resolves.toEqual(VIEW);
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method]).toEqual([`${BASE}/v1/me/development`, 'PUT']);
    expect(JSON.parse(init.body)).toEqual(BODY);
  });

  it('GETs and PUTs the agent route', async () => {
    reply(HTTP_OK, VIEW);
    await api.getAgent('a/1');
    reply(HTTP_OK, VIEW);
    await api.putAgent('a/1', BODY);
    const [read, write] = fetchMock.mock.calls;
    expect([read[0], read[1].method]).toEqual([`${BASE}/v1/agents/a%2F1/development`, 'GET']);
    expect([write[0], write[1].method]).toEqual([`${BASE}/v1/agents/a%2F1/development`, 'PUT']);
    expect(JSON.parse(write[1].body)).toEqual(BODY);
  });

  it('resolves null when the deployment has the feature off', async () => {
    reply(HTTP_NOT_FOUND, { error: 'not_found' });
    await expect(api.get()).resolves.toBeNull();
  });

  it('rejects other failures of get', async () => {
    reply(HTTP_FORBIDDEN, { error: 'nope' });
    await expect(api.get()).rejects.toBeInstanceOf(ApiError);
  });

  it('surfaces a missing step-up as the typed error', async () => {
    reply(HTTP_FORBIDDEN, { error: 'step_up_required' });
    const failure = await api.put(BODY).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe('step_up_required');
  });

  it('rejects a malformed answer', async () => {
    reply(HTTP_OK, { values: { require_gate: { value: true, source: 'elsewhere' } } });
    await expect(api.get()).rejects.toThrow();
    reply(HTTP_OK, {});
    await expect(api.putAgent('a', BODY)).rejects.toThrow();
  });
});
