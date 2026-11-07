import { Code, ConnectError } from '@connectrpc/connect';
import {
  ConnectFailureBody,
  ConnectionList,
  ConnectorListItem,
  CreateConnectionResponse,
  DisconnectFailureBody,
  PreviewConnectorResponse,
  RegisterConnectorResponse,
} from '@magnet/api-contract';
import { describe, expect, it } from 'vitest';
import {
  CONN_ID,
  HASH,
  IDS,
  KEY,
  OTHER,
  SRV_ID,
  URL_OK,
  USER,
  conn,
  expectInOrder,
  secret,
  useConnectorsServer,
} from './connectors-harness.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

const h = useConnectorsServer();
const { previewMcpServer, registerMcpServer, listMcpServers, createConnection } = h;
const { listConnections, setConnectionStatus, disconnectMcpServer } = h;
const { putApiKey, deleteCredential, secrets, logLines, call, expectNoKey } = h;

const registerBody = (over: Record<string, unknown> = {}) => ({
  url: URL_OK,
  prefix: 'acme',
  credential_handle: 'user.tok',
  expected_schema_hash: HASH,
  risk_classes: { search: 'read' },
  ...over,
});

describe('POST /v1/connectors/custom/preview', () => {
  it('passes the caller id and returns the contract shape', async () => {
    const res = await call('POST', '/v1/connectors/custom/preview', {
      url: URL_OK,
      credential_handle: 'user.tok',
    });
    expect(res.status).toBe(HTTP_OK);
    const out = PreviewConnectorResponse.parse(await res.json());
    expect(out.tools[0]).toMatchObject({ name: 'search', input_schema: { type: 'object' } });
    expect(previewMcpServer).toHaveBeenCalledWith({
      url: URL_OK,
      credentialHandle: 'user.tok',
      userId: USER,
    });
  });

  it('allows an empty handle and rejects an invalid body with 400', async () => {
    expect((await call('POST', '/v1/connectors/custom/preview', { url: URL_OK })).status).toBe(
      HTTP_OK,
    );
    const bad = await call('POST', '/v1/connectors/custom/preview', { url: 'http://x.test' });
    expect(bad.status).toBe(HTTP_BAD_REQUEST);
  });

  it('answers 401 without auth', async () => {
    const res = await call('POST', '/v1/connectors/custom/preview', { url: URL_OK }, 'bad');
    expect(res.status).toBe(HTTP_UNAUTHORIZED);
  });
});

describe('POST /v1/connectors/custom', () => {
  it('passes hash, prefix and risk classes and returns the contract shape', async () => {
    const res = await call('POST', '/v1/connectors/custom', registerBody());
    expect(res.status).toBe(HTTP_CREATED);
    expect(RegisterConnectorResponse.parse(await res.json())).toEqual({
      id: 'srv1',
      tools: [{ id: 't1', name: 'acme_search', version: 2 }],
    });
    expect(registerMcpServer).toHaveBeenCalledWith({
      ...{ userId: USER, url: URL_OK, authMethod: '', prefix: 'acme' },
      ...{ credentialHandle: 'user.tok', expectedSchemaHash: HASH },
      riskClasses: { search: 'read' },
    });
  });

  it.each([
    ['unknown name', 'user.nope', () => undefined],
    ['foreign secret', 'user.tok', () => (secrets[0] = secret(OTHER, {}))],
    ['unset secret', 'user.tok', () => (secrets[0] = secret(USER, { status: 'pending' }))],
    ['revoked secret', 'user.tok', () => (secrets[0] = secret(USER, { status: 'revoked' }))],
    ['host mismatch', 'user.tok', () => (secrets[0] = secret(USER, { host: 'other.example.com' }))],
  ])('refuses %s before any registry call', async (_why, handle, arrange) => {
    arrange();
    for (const [path, body] of [
      ['/v1/connectors/custom', registerBody({ credential_handle: handle })],
      ['/v1/connectors/custom/preview', { url: URL_OK, credential_handle: handle }],
    ] as const) {
      const res = await call('POST', path, body);
      expect(res.status).toBe(HTTP_UNPROCESSABLE);
    }
    expect(registerMcpServer).not.toHaveBeenCalled();
    expect(previewMcpServer).not.toHaveBeenCalled();
  });

  it('maps schema_changed_since_review to 409 without the server text', async () => {
    registerMcpServer.mockRejectedValue(
      new ConnectError('schema_changed_since_review', Code.FailedPrecondition),
    );
    const res = await call('POST', '/v1/connectors/custom', registerBody());
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'schema_changed_since_review' });
  });

  it('maps mcp_server_private to 422 and hides unknown server text', async () => {
    previewMcpServer.mockRejectedValue(
      new ConnectError('mcp_server_private', Code.FailedPrecondition),
    );
    const res = await call('POST', '/v1/connectors/custom/preview', { url: URL_OK });
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    registerMcpServer.mockRejectedValue(
      new ConnectError('internal secret text', Code.AlreadyExists),
    );
    const dup = await call('POST', '/v1/connectors/custom', registerBody());
    expect(dup.status).toBe(HTTP_CONFLICT);
    expect(JSON.stringify(await dup.json())).not.toContain('internal secret text');
  });
});

describe('GET /v1/connectors', () => {
  it('lists what the registry returned for the caller id', async () => {
    listMcpServers.mockResolvedValue({
      servers: [
        {
          ...{ id: 's1', name: '', url: URL_OK, prefix: 'acme', credentialHandle: 'user.tok' },
          schemaHash: HASH,
          tools: [{ toolId: 't1', version: 1, name: 'acme_search' }],
        },
      ],
    });
    const res = await call('GET', '/v1/connectors');
    expect(res.status).toBe(HTTP_OK);
    const out = (await res.json()) as unknown[];
    expect(out.map((s) => ConnectorListItem.parse(s).id)).toEqual(['s1']);
    expect(listMcpServers).toHaveBeenCalledWith({ userId: USER });
  });

  it('answers 401 without auth', async () => {
    expect((await call('GET', '/v1/connectors', undefined, 'bad')).status).toBe(HTTP_UNAUTHORIZED);
  });
});

describe('credential handle conn.<id>', () => {
  it.each([
    ['the caller’s active connection for the host', [conn()], HTTP_OK],
    ['another user’s (not listed for the caller)', [], HTTP_UNPROCESSABLE],
    ['a connection for another host', [conn({ host: 'other.example.com' })], HTTP_UNPROCESSABLE],
  ])('preview with %s', async (_why, connections, status) => {
    listConnections.mockResolvedValue({ connections });
    const body = { url: URL_OK, credential_handle: `conn.${CONN_ID}` };
    expect((await call('POST', '/v1/connectors/custom/preview', body)).status).toBe(status);
    expect(listConnections).toHaveBeenCalledWith({ userId: USER });
  });
});

describe('POST /v1/connections', () => {
  const SCHEMA_CHANGED = new ConnectError('schema_changed_since_review', Code.FailedPrecondition);
  const connect = async (over: Record<string, unknown> = {}) => {
    const res = await call('POST', '/v1/connections', {
      ...{ name: 'Acme', url: URL_OK, prefix: 'acme', api_key: KEY },
      ...{ expected_schema_hash: HASH, risk_classes: { search: 'read' } },
      ...over,
    });
    return { status: res.status, text: await res.text() };
  };

  it('creates the record, stores the key, then registers, and never returns the key', async () => {
    const { status, text } = await connect();
    expect(status).toBe(HTTP_CREATED);
    const out = CreateConnectionResponse.parse(JSON.parse(text));
    expect(out.connection).toMatchObject({ id: CONN_ID, mcp_server_id: 'srv1', status: 'active' });
    expect(createConnection).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, authKind: 'api_key', host: 'mcp.example.com' }),
    );
    expect(JSON.stringify(createConnection.mock.calls)).not.toContain(KEY);
    expect(putApiKey).toHaveBeenCalledWith({
      ...{ ...IDS, host: 'mcp.example.com', header: 'Authorization', scheme: 'Bearer', value: KEY },
    });
    expect(registerMcpServer).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, credentialHandle: `conn.${CONN_ID}` }),
    );
    expectInOrder(createConnection, putApiKey, registerMcpServer);
    expectNoKey(text);
  });

  it.each([
    ['put_api_key', putApiKey, new ConnectError(`echo ${KEY}`, Code.Internal), HTTP_BAD_GATEWAY],
    ['register_server', registerMcpServer, SCHEMA_CHANGED, HTTP_CONFLICT],
  ])('undoes the connect when %s fails', async (step, failing, err, want) => {
    failing.mockRejectedValue(err);
    const { status, text } = await connect();
    expect(status).toBe(want);
    const body = ConnectFailureBody.parse(JSON.parse(text));
    expect(body).toMatchObject({ failed_step: step, cleanup_failed: [] });
    expect(deleteCredential).toHaveBeenCalledWith(IDS);
    expect(setConnectionStatus).toHaveBeenCalledWith({ ...IDS, status: 'revoked' });
    if (step === 'put_api_key') expect(registerMcpServer).not.toHaveBeenCalled();
    expectNoKey(text);
  });

  it('reports a failed cleanup and logs it without the key', async () => {
    registerMcpServer.mockRejectedValue(new ConnectError('down', Code.Unavailable));
    deleteCredential.mockRejectedValue(new ConnectError(`echo ${KEY}`, Code.Unavailable));
    const { status, text } = await connect();
    expect(status).toBe(HTTP_UNAVAILABLE);
    expect(JSON.parse(text)).toMatchObject({
      ...{ code: 'connect_failed', failed_step: 'register_server' },
      cleanup_failed: ['delete_credential'],
    });
    expect(logLines.join('\n')).toContain('connection cleanup failed');
    expectNoKey(text);
  });

  it('rejects a bad body naming fields only, before any call', async () => {
    const { status, text } = await connect({ api_key: `${KEY} x` });
    expect([status, text.includes('api_key')]).toEqual([HTTP_BAD_REQUEST, true]);
    expect(createConnection).not.toHaveBeenCalled();
    expectNoKey(text);
  });
});

describe('GET /v1/connections', () => {
  it('lists only the caller’s connections', async () => {
    const res = await call('GET', '/v1/connections');
    expect(res.status).toBe(HTTP_OK);
    const out = ConnectionList.parse(await res.json());
    expect(out.map((x) => [x.id, x.mcp_server_id])).toEqual([[CONN_ID, SRV_ID]]);
    expect(listConnections).toHaveBeenCalledWith({ userId: USER });
    const other = await call('GET', '/v1/connections', undefined, 'good-b');
    expect(await other.json()).toEqual([]);
    expect(listConnections).toHaveBeenLastCalledWith({ userId: OTHER });
  });
});

describe('DELETE /v1/connections/:id', () => {
  const path = `/v1/connections/${CONN_ID}`;

  it('deletes the key, disconnects the server, then revokes the record', async () => {
    expect((await call('DELETE', path)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteCredential).toHaveBeenCalledWith(IDS);
    expect(disconnectMcpServer).toHaveBeenCalledWith({ userId: USER, serverId: SRV_ID });
    expect(setConnectionStatus).toHaveBeenCalledWith({ ...IDS, status: 'revoked' });
    expectInOrder(deleteCredential, disconnectMcpServer, setConnectionStatus);
  });

  it('answers 404 for another user’s connection and 400 for a bad id, with no call', async () => {
    expect((await call('DELETE', path, undefined, 'good-b')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', '/v1/connections/nope')).status).toBe(HTTP_BAD_REQUEST);
    expect(deleteCredential).not.toHaveBeenCalled();
  });

  it('names the failed step and the steps done when it stops part-way', async () => {
    disconnectMcpServer.mockRejectedValue(new ConnectError('secret text', Code.Unavailable));
    const res = await call('DELETE', path);
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    const body = await res.text();
    expect(DisconnectFailureBody.parse(JSON.parse(body))).toMatchObject({
      ...{ code: 'disconnect_incomplete', failed_step: 'disconnect_server' },
      completed_steps: ['delete_credential'],
    });
    expect(body).not.toContain('secret text');
    expect(setConnectionStatus).not.toHaveBeenCalled();
  });
});
