import { ApiError, createApi } from './api';
import {
  createSecretBody,
  NO_SECRET_FIELDS,
  secretErrorText,
  type SecretFields,
  type SecretsApi,
} from './secretsApi';

const FAKE_VALUE = 'fake-secret-value-do-not-use';
const ID = '11111111-1111-4111-8111-111111111111';
const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

const secrets = createApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://ingest',
  getToken: () => 'tok',
}).secrets as SecretsApi;

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('secrets api', () => {
  it('lists the bare array, filtered by status', async () => {
    reply(200, []);
    await expect(secrets.list({ status: 'pending' })).resolves.toEqual([]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/secrets?status=pending');
    expect(init.method).toBe('GET');
  });

  it('creates a secret with POST', async () => {
    reply(201, {});
    const body = {
      name: 'n',
      host: 'a.example',
      scheme: 'bearer' as const,
      value: FAKE_VALUE,
      pathPrefixes: [],
      agentIds: [],
      unscopedDefault: false,
      respectExistingAuth: false,
    };
    await secrets.create(body);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/secrets');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it('sends the value in the PUT body and never in the URL', async () => {
    reply(200, {});
    await secrets.setValue(ID, FAKE_VALUE);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/secrets/${ID}/value`);
    expect(url).not.toContain(FAKE_VALUE);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ value: FAKE_VALUE });
  });

  it('revokes with DELETE and accepts the 204', async () => {
    reply(204);
    await expect(secrets.revoke(ID)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/secrets/${ID}`);
    expect(init.method).toBe('DELETE');
  });

  it('updates routing with PATCH on /routing and returns the summary', async () => {
    reply(200, { id: ID });
    await expect(
      secrets.updateRouting(ID, { pathPrefixes: ['/a'], unscopedDefault: true }),
    ).resolves.toEqual({ id: ID });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/secrets/${ID}/routing`);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ pathPrefixes: ['/a'], unscopedDefault: true });
  });

  it('deletes the record of a revoked secret with DELETE on /record', async () => {
    reply(204);
    await expect(secrets.deleteRecord(ID)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/secrets/${ID}/record`);
    expect(init.method).toBe('DELETE');
  });
});

describe('createSecretBody', () => {
  const fields: SecretFields = { ...NO_SECRET_FIELDS, name: 'n', host: 'a.example' };

  it('sends the routing fields with the API defaults when none are set', () => {
    expect(createSecretBody(fields, FAKE_VALUE)).toEqual({
      name: 'n',
      host: 'a.example',
      scheme: 'bearer',
      value: FAKE_VALUE,
      pathPrefixes: [],
      agentIds: [],
      unscopedDefault: false,
      respectExistingAuth: false,
    });
  });

  it('sends the routing fields trimmed and without blank entries', () => {
    const routed = {
      ...fields,
      pathPrefixes: [' /a ', ' '],
      agentIds: ['ag-1', ''],
      unscopedDefault: true,
      respectExistingAuth: true,
    };
    expect(createSecretBody(routed, FAKE_VALUE)).toMatchObject({
      pathPrefixes: ['/a'],
      agentIds: ['ag-1'],
      unscopedDefault: true,
      respectExistingAuth: true,
    });
  });
});

describe('secretErrorText', () => {
  it.each([
    [new ApiError(409, 'conflict', 'secret_conflict'), /name or host is already in use/],
    [
      new ApiError(409, 'conflict', 'secret_conflict', {
        code: 'secret_conflict',
        message: 'the route conflicts with secret "x" on prefix /a',
      }),
      /the route conflicts with secret "x" on prefix \/a/,
    ],
    [new ApiError(409, 'conflict', 'secret_revoked'), /was revoked/],
    [new ApiError(409, 'conflict', 'secret_not_revoked'), /Only revoked secrets can be deleted/],
    [new ApiError(400, 'validation', 'invalid_body'), /not accepted/],
    [new ApiError(413, 'too_large'), /too long/],
    [new ApiError(404, 'not_found', 'unknown_secret'), /no longer exists/],
    [new ApiError(503, 'unknown', 'secrets_unavailable'), /Could not reach/],
    [new ApiError(502, 'unknown', 'bad_gateway'), /Could not reach/],
    [new Error(FAKE_VALUE), /Something went wrong/],
  ])('gives a fixed message for %s', (error, text) => {
    const message = secretErrorText(error);
    expect(message).toMatch(text);
    expect(message).not.toContain(FAKE_VALUE);
  });
});
