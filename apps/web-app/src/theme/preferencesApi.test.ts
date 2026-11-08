import { preferencesApi } from './preferencesApi';

const HTTP_OK = 200;
const TOKEN = 'tok';
const URL = 'http://api/v1/me/preferences';

const fetchMock = jest.fn();

function reply(body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: true, status: HTTP_OK, json: async () => body });
}

const api = preferencesApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://i',
  getToken: () => TOKEN,
});

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('preferencesApi', () => {
  it('GETs the stored theme with a bearer token', async () => {
    reply({ theme: 'dark' });
    await expect(api.get()).resolves.toBe('dark');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(URL);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('PUTs {theme} and returns the saved theme', async () => {
    reply({ theme: 'light' });
    await expect(api.put('light')).resolves.toBe('light');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(URL);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ theme: 'light' });
  });

  it('rejects a response with a bad shape', async () => {
    reply({ theme: 'neon' });
    await expect(api.get()).rejects.toThrow();
    reply({});
    await expect(api.put('auto')).rejects.toThrow();
  });
});
