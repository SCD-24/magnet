import { ApiError } from '../api';
import {
  connectFailureOf,
  connectionsApi,
  disconnectFailureOf,
  type ConnectionsApi,
} from './connectionsApi';

const FAKE_KEY = 'fake-api-key-do-not-use';
const CONN_ID = '01HZX3K5M7N9P2Q4R6S8T0V2WX';
const AGENT_ID = '01HZX3K5M7N9P2Q4R6S8T0V2AG';
const SCHEMA_HASH = 'abc123';
const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

const api: ConnectionsApi = connectionsApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://ingest',
  getToken: () => 'tok',
});

const newConnection = {
  name: 'docs',
  url: 'https://mcp.example.com/mcp',
  prefix: 'docs',
  api_key: FAKE_KEY,
  expected_schema_hash: SCHEMA_HASH,
  risk_classes: { search: 'read' as const },
};

const connection = {
  id: CONN_ID,
  name: 'docs',
  auth_kind: 'api_key',
  host: 'mcp.example.com',
  status: 'active' as const,
  mcp_server_id: null,
  write_enabled: false,
  listed_id: '',
  pending_changes: 0,
  paused_tools: 0,
  created_at: '2026-11-07T00:00:00.000Z',
};

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('connectors api', () => {
  it('previews a connector with POST and parses the tools', async () => {
    reply(200, { tools: [], schema_hash: SCHEMA_HASH });
    const body = { url: 'https://mcp.example.com/mcp' };
    await expect(api.previewConnector(body)).resolves.toEqual({
      tools: [],
      schema_hash: SCHEMA_HASH,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connectors/custom/preview');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it('registers a connector with POST', async () => {
    reply(201, { id: CONN_ID, tools: [] });
    const body = {
      url: 'https://mcp.example.com/mcp',
      prefix: 'docs',
      credential_handle: '',
      expected_schema_hash: SCHEMA_HASH,
      risk_classes: {},
    };
    await expect(api.registerConnector(body)).resolves.toEqual({ id: CONN_ID, tools: [] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connectors/custom');
    expect(init.method).toBe('POST');
  });

  it('lists the caller connectors with GET', async () => {
    reply(200, []);
    await expect(api.listConnectors()).resolves.toEqual([]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connectors');
    expect(init.method).toBe('GET');
  });
});

describe('connections api', () => {
  it('lists connections with GET', async () => {
    reply(200, [connection]);
    await expect(api.listConnections()).resolves.toEqual([connection]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connections');
    expect(init.method).toBe('GET');
  });

  it('lists connections without counts with counts=0 and leaves the parse to the caller', async () => {
    const lean: Partial<typeof connection> = { ...connection };
    delete lean.pending_changes;
    delete lean.paused_tools;
    reply(200, [lean]);
    await expect(api.listConnections({ counts: false })).resolves.toEqual([lean]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connections?counts=0');
    expect(init.method).toBe('GET');
  });

  it('reads the pending changes of a connection with GET', async () => {
    const changes = { server_id: CONN_ID, schema_hash: SCHEMA_HASH, changes: [] };
    reply(200, changes);
    await expect(api.getConnectionChanges(CONN_ID)).resolves.toEqual(changes);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/connections/${CONN_ID}/changes`);
    expect(init.method).toBe('GET');
  });

  it('approves the reviewed changes with POST and the hash and classes', async () => {
    reply(200, { id: CONN_ID, tools: [] });
    const body = { expected_schema_hash: SCHEMA_HASH, risk_classes: { search: 'read' as const } };
    await expect(api.approveConnectionChanges(CONN_ID, body)).resolves.toEqual({
      id: CONN_ID,
      tools: [],
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/connections/${CONN_ID}/changes/approve`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it('deletes a connection with DELETE and accepts the 204', async () => {
    reply(204);
    await expect(api.deleteConnection(CONN_ID)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/connections/${CONN_ID}`);
    expect(init.method).toBe('DELETE');
  });

  it('sends the pasted key only in the request body', async () => {
    reply(201, { connection, server: { id: CONN_ID, tools: [] } });
    await api.createConnection(newConnection);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connections');
    expect(init.method).toBe('POST');
    expect(url).not.toContain(FAKE_KEY);
    expect(JSON.stringify(init.headers)).not.toContain(FAKE_KEY);
    expect(JSON.parse(init.body).api_key).toBe(FAKE_KEY);
  });

  it('keeps the key out of a failure when the server echoes it', async () => {
    reply(400, { code: 'invalid_body', message: `rejected ${FAKE_KEY}` });
    const error = await api.createConnection(newConnection).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(String((error as Error).message)).not.toContain(FAKE_KEY);
    expect(JSON.stringify((error as ApiError).body ?? null)).not.toContain(FAKE_KEY);
  });

  it('surfaces a connect step failure as a typed error', async () => {
    const failure = {
      code: 'connect_failed',
      message: 'registering the server failed',
      failed_step: 'register_server',
      cleanup_failed: ['revoke_connection'],
    };
    reply(502, failure);
    const error = await api.createConnection(newConnection).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(502);
    expect(connectFailureOf(error)).toEqual(failure);
    expect(String((error as Error).message)).not.toContain(FAKE_KEY);
  });

  it('surfaces a disconnect step failure as a typed error', async () => {
    const failure = {
      code: 'disconnect_incomplete',
      message: 'disconnecting stopped at disconnect_server; retry',
      failed_step: 'disconnect_server',
      completed_steps: ['delete_credential'],
    };
    reply(503, failure);
    const error = await api.deleteConnection(CONN_ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(503);
    expect(disconnectFailureOf(error)).toEqual(failure);
    expect(connectFailureOf(error)).toBeNull();
  });
});

describe('agent connection grant', () => {
  it('grants with PUT and the write flag in the body', async () => {
    reply(200, {
      agent_id: AGENT_ID,
      connection_id: CONN_ID,
      write: true,
      version: 2,
      tools: [],
      replaced_connection_ids: [],
    });
    await api.grantAgentConnection(AGENT_ID, CONN_ID, { write: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/agents/${AGENT_ID}/connections/${CONN_ID}`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ write: true });
  });

  it('sends an empty body when no write flag is given', async () => {
    reply(200, {
      agent_id: AGENT_ID,
      connection_id: CONN_ID,
      write: false,
      version: 1,
      tools: [],
      replaced_connection_ids: [],
    });
    await api.grantAgentConnection(AGENT_ID, CONN_ID);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({});
  });

  it('reads the risk class of each action of a granted tool', async () => {
    reply(200, {
      toolId: 'mcp_x_find',
      actions: [{ action: 'find', level: 'ask', riskClass: 'read' }],
    });
    const result = await api.getAgentToolPermissions(AGENT_ID, 'mcp_x_find');
    expect(fetchMock.mock.calls[0][0]).toBe(
      `http://api/v1/agents/${AGENT_ID}/tools/mcp_x_find/permissions`,
    );
    expect(result.actions[0]?.riskClass).toBe('read');
  });
});

describe('listed connectors api', () => {
  it('lists the listed connectors with GET', async () => {
    reply(200, []);
    await expect(api.listListed()).resolves.toEqual([]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connectors/listed');
    expect(init.method).toBe('GET');
  });

  it('starts a sign-in with POST and the listed id', async () => {
    const started = { authorize_url: 'https://accounts.example/authorize', connection_id: CONN_ID };
    reply(200, started);
    await expect(api.startListed('calendar')).resolves.toEqual(started);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connectors/listed/start');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ listed_id: 'calendar' });
  });

  it('completes a sign-in with POST and the state and code', async () => {
    reply(200, { connection_id: CONN_ID, write: false });
    await api.completeListed({ state: 'st', code: 'cd' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connectors/listed/complete');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ state: 'st', code: 'cd' });
  });

  it('enables write with POST and the connection id', async () => {
    reply(200, { authorize_url: 'https://accounts.example/authorize' });
    await api.enableWrite(CONN_ID);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/connectors/listed/enable-write');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ connection_id: CONN_ID });
  });
});
