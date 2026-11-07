import { Code, ConnectError } from '@connectrpc/connect';
import {
  ConnectFailureBody,
  PreviewConnectorResponse,
  RegisterConnectorResponse,
} from '@magnet/api-contract';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import {
  CONN_ID,
  HASH,
  IDS,
  KEY,
  URL_OK,
  USER,
  conn,
  expectInOrder,
  useConnectorsServer,
} from './connectors-harness.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const HTTP_BAD_GATEWAY = 502;
const PREVIEW = '/v1/connectors/custom/preview';
const REGISTER = '/v1/connectors/custom';

const h = useConnectorsServer();
const { previewMcpServer, registerMcpServer, createConnection, listConnections } = h;
const { setConnectionStatus, disconnectMcpServer, putApiKey, deleteCredential } = h;
const { call, expectNoKey } = h;

const send = async (path: string, body: unknown) => {
  const res = await call('POST', path, body);
  return { status: res.status, text: await res.text() };
};

describe('POST /v1/connectors/custom/preview with api_key', () => {
  it('creates the connection, stores the key, previews with conn.<id>, never returns the key', async () => {
    const { status, text } = await send(PREVIEW, { url: URL_OK, api_key: KEY });
    expect(status).toBe(HTTP_OK);
    const out = PreviewConnectorResponse.parse(JSON.parse(text));
    expect(out).toMatchObject({ connection_id: CONN_ID, schema_hash: HASH });
    expect(createConnection).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, name: 'mcp.example.com', host: 'mcp.example.com' }),
    );
    expect(putApiKey).toHaveBeenCalledWith({
      ...{ ...IDS, host: 'mcp.example.com', header: 'Authorization', scheme: 'Bearer', value: KEY },
    });
    expect(previewMcpServer).toHaveBeenCalledWith({
      ...{ url: URL_OK, credentialHandle: `conn.${CONN_ID}`, userId: USER },
    });
    expectInOrder(createConnection, putApiKey, previewMcpServer);
    expect(
      JSON.stringify([createConnection.mock.calls, previewMcpServer.mock.calls]),
    ).not.toContain(KEY);
    expectNoKey(text);
  });

  it('passes the name, header and scheme it was given', async () => {
    const body = { url: URL_OK, api_key: KEY, name: 'Acme', header: 'X-Api-Key', scheme: '' };
    expect((await send(PREVIEW, body)).status).toBe(HTTP_OK);
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({ name: 'Acme' }));
    expect(putApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ header: 'X-Api-Key', scheme: '' }),
    );
  });

  it.each([
    ['put_api_key', putApiKey, new ConnectError(`echo ${KEY}`, Code.Internal), HTTP_BAD_GATEWAY],
    [
      'preview_server',
      previewMcpServer,
      new ConnectError('mcp_server_private', Code.FailedPrecondition),
      HTTP_UNPROCESSABLE,
    ],
  ])(
    'removes the key and revokes the connection when %s fails',
    async (step, failing, err, want) => {
      failing.mockRejectedValue(err);
      const { status, text } = await send(PREVIEW, { url: URL_OK, api_key: KEY });
      expect(status).toBe(want);
      const body = ConnectFailureBody.parse(JSON.parse(text));
      expect(body).toMatchObject({ failed_step: step, cleanup_failed: [] });
      expect(deleteCredential).toHaveBeenCalledWith(IDS);
      expect(setConnectionStatus).toHaveBeenCalledWith({ ...IDS, status: 'revoked' });
      if (step === 'put_api_key') expect(previewMcpServer).not.toHaveBeenCalled();
      expectNoKey(text);
    },
  );

  it('reports a failed cleanup without the key', async () => {
    previewMcpServer.mockRejectedValue(new ConnectError('down', Code.Internal));
    setConnectionStatus.mockRejectedValue(new ConnectError(`echo ${KEY}`, Code.Internal));
    const { status, text } = await send(PREVIEW, { url: URL_OK, api_key: KEY });
    expect(status).toBe(HTTP_BAD_GATEWAY);
    expect(JSON.parse(text)).toMatchObject({
      ...{ code: 'connect_failed', failed_step: 'preview_server' },
      cleanup_failed: ['revoke_connection'],
    });
    expectNoKey(text);
  });

  it.each([
    ['a key with a credential handle', { api_key: KEY, credential_handle: 'user.tok' }],
    ['a name without a key', { name: 'Acme' }],
    ['a key with a space', { api_key: `${KEY} x` }],
  ])('rejects %s with 400 before any call', async (_why, over) => {
    const { status, text } = await send(PREVIEW, { url: URL_OK, ...over });
    expect(status).toBe(HTTP_BAD_REQUEST);
    expect(createConnection).not.toHaveBeenCalled();
    expect(previewMcpServer).not.toHaveBeenCalled();
    expectNoKey(text);
  });

  it('creates nothing without api_key', async () => {
    const { status, text } = await send(PREVIEW, { url: URL_OK });
    expect(status).toBe(HTTP_OK);
    expect(JSON.parse(text)).not.toHaveProperty('connection_id');
    expect(createConnection).not.toHaveBeenCalled();
    expect(putApiKey).not.toHaveBeenCalled();
  });
});

describe('POST /v1/connectors/custom with connection_id', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    ...{ url: URL_OK, prefix: 'acme', credential_handle: '', connection_id: CONN_ID },
    ...{ expected_schema_hash: HASH, risk_classes: { search: 'read' } },
    ...over,
  });

  it('binds the existing connection without creating one or storing a key', async () => {
    listConnections.mockResolvedValue({ connections: [conn()] });
    const { status, text } = await send(REGISTER, body());
    expect(status).toBe(HTTP_CREATED);
    expect(RegisterConnectorResponse.parse(JSON.parse(text)).id).toBe('srv1');
    expect(registerMcpServer).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, credentialHandle: `conn.${CONN_ID}` }),
    );
    expect(createConnection).not.toHaveBeenCalled();
    expect(putApiKey).not.toHaveBeenCalled();
  });

  it.each([
    ['bound to a server', [conn({ mcpServerId: 'srv0' })]],
    ['revoked', [conn({ status: 'revoked' })]],
    ['for another host', [conn({ host: 'other.example.com' })]],
    ['not the caller’s', []],
  ])('refuses a connection %s with 422 before registering', async (_why, connections) => {
    listConnections.mockResolvedValue({ connections });
    expect((await send(REGISTER, body())).status).toBe(HTTP_UNPROCESSABLE);
    expect(registerMcpServer).not.toHaveBeenCalled();
  });

  it('rejects a credential handle naming another connection with 400', async () => {
    const other = body({ credential_handle: `conn.${ulid()}` });
    expect((await send(REGISTER, other)).status).toBe(HTTP_BAD_REQUEST);
    expect(registerMcpServer).not.toHaveBeenCalled();
  });

  it('keeps the connection when the registration fails', async () => {
    listConnections.mockResolvedValue({ connections: [conn()] });
    registerMcpServer.mockRejectedValue(
      new ConnectError('schema_changed_since_review', Code.FailedPrecondition),
    );
    const { status, text } = await send(REGISTER, body({ credential_handle: `conn.${CONN_ID}` }));
    expect([status, JSON.parse(text).code]).toEqual([HTTP_CONFLICT, 'schema_changed_since_review']);
    expect(deleteCredential).not.toHaveBeenCalled();
    expect(setConnectionStatus).not.toHaveBeenCalled();
  });
});

describe('DELETE /v1/connections/:id of an unbound connection', () => {
  it('deletes the key and revokes without disconnecting a server', async () => {
    listConnections.mockResolvedValue({ connections: [conn()] });
    expect((await call('DELETE', `/v1/connections/${CONN_ID}`)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteCredential).toHaveBeenCalledWith(IDS);
    expect(disconnectMcpServer).not.toHaveBeenCalled();
    expect(setConnectionStatus).toHaveBeenCalledWith({ ...IDS, status: 'revoked' });
  });
});
