import { ApiError } from '../api';
import { agentTemplatesApi } from './agentTemplatesApi';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_CONFLICT = 409;
const BASE = 'http://api/v1/me/agent-templates';
const KEY = 'custom-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const KEY_SETUP = 'custom-01arz3ndektsv4rrffq69g5fav';

const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

const api = agentTemplatesApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://i',
  getToken: () => 't',
});

const template = {
  key: KEY,
  builtin: false,
  customized: false,
  title: 'Writer',
  description: '',
  instructions: 'Write well.',
  cardDescription: '',
  handleHint: 'writer',
};
const body = { title: 'Writer', description: '', instructions: 'Write well.' };

function lastCall(): { url: string; method: string; body?: string } {
  const [url, init] = fetchMock.mock.calls.at(-1);
  return { url, method: init.method, body: init.body };
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('agentTemplatesApi', () => {
  it('lists, creates, updates, deletes and resets against the contract paths', async () => {
    reply(HTTP_OK, { templates: [template] });
    await expect(api.listTemplates()).resolves.toEqual([template]);
    expect(lastCall()).toMatchObject({ url: BASE, method: 'GET' });

    reply(HTTP_CREATED, template);
    await expect(api.createTemplate(body)).resolves.toEqual(template);
    expect(lastCall()).toEqual({ url: BASE, method: 'POST', body: JSON.stringify(body) });

    reply(HTTP_OK, template);
    await expect(api.updateTemplate(KEY, body)).resolves.toEqual(template);
    expect(lastCall()).toMatchObject({ url: `${BASE}/${KEY}`, method: 'PUT' });

    reply(HTTP_NO_CONTENT);
    await expect(api.deleteTemplate(KEY)).resolves.toBeUndefined();
    expect(lastCall()).toMatchObject({ url: `${BASE}/${KEY}`, method: 'DELETE' });

    reply(HTTP_NO_CONTENT);
    await expect(api.resetDefaults()).resolves.toBeUndefined();
    expect(lastCall()).toMatchObject({ url: `${BASE}:reset`, method: 'POST' });
  });

  it('sends the setup key with the texts', async () => {
    const withSetup = { ...body, setupKey: 'general' };
    reply(HTTP_CREATED, { ...template, setupKey: 'general' });
    await api.createTemplate(withSetup);
    expect(lastCall()).toEqual({ url: BASE, method: 'POST', body: JSON.stringify(withSetup) });
    reply(HTTP_OK, { ...template, setupKey: KEY_SETUP });
    await api.updateTemplate(KEY, { ...body, setupKey: KEY_SETUP });
    expect(JSON.parse(lastCall().body ?? '')).toEqual({ ...body, setupKey: KEY_SETUP });
  });

  it('rejects a malformed list and surfaces the limit as an ApiError', async () => {
    reply(HTTP_OK, { templates: [{ key: 1 }] });
    await expect(api.listTemplates()).rejects.toThrow();
    reply(HTTP_CONFLICT, { code: 'template_limit' });
    await expect(api.createTemplate(body)).rejects.toBeInstanceOf(ApiError);
  });
});
