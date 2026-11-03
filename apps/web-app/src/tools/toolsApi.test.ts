import { ApiError } from '../api';
import { toolsApi } from './toolsApi';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;
const TOKEN = 'tok';
const BASE = 'http://api/v1/me/tools';

const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

const api = toolsApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => TOKEN });

const entry = {
  id: 'computer',
  name: 'computer',
  displayName: 'Computer',
  description: 'Run commands in a sandbox.',
  actions: [
    { name: 'run', description: 'Run a command.', risk: 'write-reversible' },
    { name: 'read', description: 'Read a file.', risk: 'read' },
  ],
  includeInNewAgents: false,
  default: true,
};

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('listTools', () => {
  it('GETs the list with a bearer token and returns the tools', async () => {
    reply(HTTP_OK, { tools: [entry] });
    await expect(api.listTools()).resolves.toEqual([entry]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(BASE);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('rejects with the status on a non-2xx response', async () => {
    reply(HTTP_SERVER_ERROR, { error: 'boom' });
    await expect(api.listTools()).rejects.toMatchObject({ status: HTTP_SERVER_ERROR });
  });

  it('rejects a body that fails the contract', async () => {
    reply(HTTP_OK, { tools: [{ ...entry, actions: [{ ...entry.actions[0], risk: 'nuclear' }] }] });
    await expect(api.listTools()).rejects.toThrow();
  });
});

describe('setIncluded', () => {
  it('PUTs the JSON body to the tool URL and returns the saved tool', async () => {
    const saved = { ...entry, includeInNewAgents: true };
    reply(HTTP_OK, saved);
    await expect(api.setIncluded('computer', true)).resolves.toEqual(saved);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/computer`);
    expect(init.method).toBe('PUT');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ includeInNewAgents: true });
  });

  it('percent-encodes the tool id', async () => {
    reply(HTTP_OK, entry);
    await api.setIncluded('a/b c', false);
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/a%2Fb%20c`);
  });

  it('rejects with an ApiError on a non-2xx response', async () => {
    reply(HTTP_NOT_FOUND, { error: 'not found' });
    const error = await api.setIncluded('nope', true).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: HTTP_NOT_FOUND });
  });

  it('rejects a body that fails the contract', async () => {
    reply(HTTP_OK, { id: 'computer' });
    await expect(api.setIncluded('computer', true)).rejects.toThrow();
  });
});

describe('resetTool', () => {
  it('DELETEs the tool URL without a body and accepts 204', async () => {
    reply(HTTP_NO_CONTENT);
    await expect(api.resetTool('computer')).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/computer`);
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('rejects with the status on a non-2xx response', async () => {
    reply(HTTP_SERVER_ERROR, { error: 'boom' });
    await expect(api.resetTool('computer')).rejects.toMatchObject({ status: HTTP_SERVER_ERROR });
  });
});
