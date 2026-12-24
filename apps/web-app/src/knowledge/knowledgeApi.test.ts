import { ApiError } from '../api';
import { knowledgeApi } from './knowledgeApi';

const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const PIN_ID = 'pin/1';
const RETRIEVAL = 'http://api/v1/me/retrieval';
const EMBEDDING_MODELS = 'http://api/v1/embedding-models';
const PINS = `http://api/v1/agents/${AGENT}/pins`;
const PIN_URL = `${PINS}/pin%2F1`;

const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function lastCall(): { url: string; method: string; body?: string } {
  const [url, init] = fetchMock.mock.calls.at(-1);
  return { url, method: init.method, body: init.body };
}

const api = knowledgeApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 't' });

const STATUS = {
  embedding: { embeddings: 'off', version: 2 },
  deploymentModel: null,
  effectiveModel: null,
  indexed: { memory: 1, history: 2, files: 3, skills: 4 },
  pending: 0,
  embedded: 0,
};
const PIN = {
  id: PIN_ID,
  title: 'Notes',
  sourcePath: null,
  chars: 12,
  trusted: false,
  changed: false,
  pinnedAt: '2026-01-01T00:00:00Z',
};
const PINS_LIST = { pins: [PIN], usedChars: 12, maxChars: 48000 };

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('knowledgeApi', () => {
  it('reads and replaces the retrieval setting', async () => {
    reply(200, STATUS);
    await expect(api.getRetrieval()).resolves.toEqual(STATUS);
    expect(lastCall()).toMatchObject({ url: RETRIEVAL, method: 'GET' });

    const setting = { embeddings: 'custom' as const, provider: 'p', model: 'm' };
    reply(200, STATUS);
    await expect(api.putRetrieval(setting, 2)).resolves.toEqual(STATUS);
    expect(lastCall()).toEqual({
      url: RETRIEVAL,
      method: 'PUT',
      body: JSON.stringify({ setting, version: 2 }),
    });

    const catalog = {
      models: [
        {
          provider: 'openai',
          model: 'text-embedding-3-small',
          display_name: 'text-embedding-3-small',
          context_length: 8191,
        },
      ],
    };
    reply(200, catalog);
    await expect(api.listEmbeddingModels()).resolves.toEqual(catalog);
    expect(lastCall()).toMatchObject({ url: EMBEDDING_MODELS, method: 'GET' });
  });

  it('lists, creates, trusts, refreshes and deletes pins', async () => {
    reply(200, PINS_LIST);
    await expect(api.listPins(AGENT)).resolves.toEqual(PINS_LIST);
    expect(lastCall()).toMatchObject({ url: PINS, method: 'GET' });

    const body = { title: 'Notes', text: 'some text' };
    reply(201, PIN);
    await expect(api.createPin(AGENT, body)).resolves.toEqual(PIN);
    expect(lastCall()).toEqual({ url: PINS, method: 'POST', body: JSON.stringify(body) });

    reply(200, { ...PIN, trusted: true });
    await expect(api.setPinTrusted(AGENT, PIN_ID, true)).resolves.toMatchObject({ trusted: true });
    expect(lastCall()).toEqual({
      url: PIN_URL,
      method: 'PATCH',
      body: JSON.stringify({ trusted: true }),
    });

    reply(200, PIN);
    await expect(api.refreshPin(AGENT, PIN_ID)).resolves.toEqual(PIN);
    expect(lastCall()).toEqual({ url: `${PIN_URL}/refresh`, method: 'POST', body: undefined });

    reply(204);
    await expect(api.deletePin(AGENT, PIN_ID)).resolves.toBeUndefined();
    expect(lastCall()).toMatchObject({ url: PIN_URL, method: 'DELETE' });
  });

  it('reads 404 as feature off for reads and rejects for writes', async () => {
    reply(404, { code: 'not_found' });
    await expect(api.getRetrieval()).resolves.toBeNull();
    reply(404, { code: 'not_found' });
    await expect(api.listPins(AGENT)).resolves.toBeNull();

    reply(404, { code: 'not_found' });
    await expect(api.putRetrieval({ embeddings: 'off' }, 0)).rejects.toBeInstanceOf(ApiError);
    reply(404, { code: 'not_found' });
    await expect(api.createPin(AGENT, { path: 'a.md' })).rejects.toBeInstanceOf(ApiError);
    reply(404, { code: 'not_found' });
    await expect(api.setPinTrusted(AGENT, PIN_ID, true)).rejects.toBeInstanceOf(ApiError);
    reply(404, { code: 'not_found' });
    await expect(api.refreshPin(AGENT, PIN_ID)).rejects.toBeInstanceOf(ApiError);
    reply(404, { code: 'not_found' });
    await expect(api.deletePin(AGENT, PIN_ID)).rejects.toBeInstanceOf(ApiError);
  });

  it('rethrows other read failures and rejects a body that breaks the schema', async () => {
    reply(500, {});
    await expect(api.getRetrieval()).rejects.toBeInstanceOf(ApiError);
    reply(200, { embedding: 1 });
    await expect(api.getRetrieval()).rejects.toThrow();
    reply(200, { pins: 'x' });
    await expect(api.listPins(AGENT)).rejects.toThrow();
    reply(201, { id: 1 });
    await expect(api.createPin(AGENT, { path: 'a.md' })).rejects.toThrow();
    reply(200, { id: 1 });
    await expect(api.refreshPin(AGENT, PIN_ID)).rejects.toThrow();
  });
});
