import { ApiError, createApi } from './api';
import { classifySaveError } from './modelsApi';
import { readFixture } from './test/contractFixtures';

const fetchMock = jest.fn();
const AGENT_ID = '01J0000000000000000000AGNT';

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

const api = createApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.catch((e: unknown) => e);
}

const request = readFixture('set-model.request.json') as Parameters<typeof api.setAgentModel>[1];
const unpin = readFixture('unpin.request.json') as Parameters<typeof api.setAgentModel>[1];

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('listModels', () => {
  it('parses the ok and empty lists', async () => {
    const ok = readFixture('list-models.ok.json');
    reply(200, ok);
    await expect(api.listModels()).resolves.toEqual(ok);
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/models');
    reply(200, readFixture('list-models.empty.json'));
    await expect(api.listModels()).resolves.toEqual({ models: [] });
  });

  it('keeps the 503 body on the error', async () => {
    const body = readFixture('list-models.503.json');
    reply(503, body);
    const error = await failure(api.listModels());
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, body });
  });
});

describe('setAgentModel', () => {
  it('sends the request fixture verbatim with PUT and a bearer token', async () => {
    reply(200, readFixture('set-model.200.json'));
    const agent = await api.setAgentModel(AGENT_ID, request);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/agents/${AGENT_ID}/model`);
    expect(init.method).toBe('PUT');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual(request);
    expect(agent).toEqual(readFixture('set-model.200.json'));
  });

  it('forwards acknowledge in the PUT body', async () => {
    const acknowledged = readFixture('set-model.request-acknowledged.json') as Parameters<
      typeof api.setAgentModel
    >[1];
    reply(200, readFixture('set-model.200.json'));
    await api.setAgentModel(AGENT_ID, acknowledged);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(acknowledged);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).acknowledge).toBe(true);
  });

  it('sends empty strings to unpin and parses the null pair', async () => {
    reply(200, readFixture('unpin.200.json'));
    const agent = await api.setAgentModel(AGENT_ID, unpin);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(unpin);
    expect(agent).toMatchObject({ model_provider: null, model_id: null, version: 5 });
  });
});

describe('getAgent', () => {
  it.each(['set-model.200.json', 'unpin.200.json'])('GETs and parses %s', async (name) => {
    const fixture = readFixture(name);
    reply(200, fixture);
    await expect(api.getAgent(AGENT_ID)).resolves.toEqual(fixture);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/agents/${AGENT_ID}`);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });
});

describe('classifySaveError 502', () => {
  it('maps the agent_read_failed fixture to unread', async () => {
    reply(502, readFixture('set-model.502-read-failed.json'));
    const error = await failure(api.setAgentModel(AGENT_ID, request));
    expect(classifySaveError(error)).toEqual({ kind: 'unread' });
  });

  it('maps a 502 registry_unavailable to other', async () => {
    reply(502, { code: 'registry_unavailable', message: 'registry unavailable' });
    const error = await failure(api.setAgentModel(AGENT_ID, request));
    expect(classifySaveError(error)).toEqual({ kind: 'other' });
  });
});

describe('classifySaveError', () => {
  it('maps a 409 to stale with the fixture agent', async () => {
    const body = readFixture('set-model.409.json') as { agent: unknown };
    reply(409, body);
    const error = await failure(api.setAgentModel(AGENT_ID, request));
    expect(classifySaveError(error)).toEqual({ kind: 'stale', agent: body.agent });
  });

  it.each(['set-model.422-eval-required.json', 'set-model.422-eval-failed.json'])(
    'maps %s to eval, never stale',
    async (name) => {
      const body = readFixture(name) as { code: string };
      reply(422, body);
      const error = await failure(api.setAgentModel(AGENT_ID, request));
      expect(classifySaveError(error)).toEqual({ kind: 'eval', code: body.code });
    },
  );

  it('maps a 400 model_not_available to unavailable', async () => {
    reply(400, readFixture('set-model.400-model-not-available.json'));
    const error = await failure(api.setAgentModel(AGENT_ID, request));
    expect(classifySaveError(error)).toEqual({ kind: 'unavailable' });
  });

  it('maps a 422 no_active_definition to other', () => {
    const error = new ApiError(422, 'unknown', 'no_active_definition', {
      code: 'no_active_definition',
      message: 'm',
    });
    expect(classifySaveError(error)).toEqual({ kind: 'other' });
  });

  it.each([
    [403, 'set-model.403.json'],
    [404, 'set-model.404.json'],
    [400, 'set-model.400-half-set.json'],
  ])('maps %i to other', async (status, name) => {
    reply(status, readFixture(name));
    const error = await failure(api.setAgentModel(AGENT_ID, request));
    expect(classifySaveError(error)).toEqual({ kind: 'other' });
    expect(classifySaveError(new Error('x'))).toEqual({ kind: 'other' });
  });
});
