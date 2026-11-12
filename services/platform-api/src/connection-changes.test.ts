import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ConnectionChangesResponse, ConnectionList } from '@magnet/api-contract';
import type { ToolAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONN_ID, OTHER, SRV_ID, USER, conn } from './connectors-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HASH = 'abc123';
const APPROVE = `/v1/connections/${CONN_ID}/changes/approve`;
const CHANGES = `/v1/connections/${CONN_ID}/changes`;

const change = (over: Record<string, unknown> = {}) => ({
  ...{ name: 'lookup', kind: 'schema_changed', oldDescription: 'a', newDescription: 'b' },
  ...{ oldSchemaHash: 'aa', newSchemaHash: 'bb', proposedClass: 'spend', paused: false },
  ...over,
});

const listConnections = vi.fn();
const getMcpServerChanges = vi.fn();
const approveMcpServerChange = vi.fn();
const toolAdmin = {
  listConnections,
  getMcpServerChanges,
  approveMcpServerChange,
} as unknown as Client<typeof ToolAdmin>;

let server: HttpServer;
let base = '';
const logger = createLogger('test', 'silent');

beforeAll(async () => {
  const deps = {
    ...{ verifier: stubVerifier, userDirectory: stubDirectory({ a: USER, b: OTHER }, USER) },
    ...{ agents: {} as never, pool: {} as pg.Pool, logger, toolAdmin },
    webOrigin: 'https://app.example',
  };
  const opts = { service: 'platform-api', port: 0, host: '127.0.0.1', logger };
  server = await startHttpServer({ ...opts, handler: createRoutes(deps) });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  for (const f of [listConnections, getMcpServerChanges, approveMcpServerChange]) f.mockReset();
  listConnections.mockResolvedValue({ connections: [conn({ mcpServerId: SRV_ID })] });
  getMcpServerChanges.mockResolvedValue({
    ...{ serverId: SRV_ID, schemaHash: HASH },
    changes: [change(), change({ name: 'other', paused: true })],
  });
  approveMcpServerChange.mockResolvedValue({
    id: SRV_ID,
    tools: [{ toolId: 't1', version: 2, name: 'acme_lookup' }],
  });
});

const call = (method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const approveBody = { expected_schema_hash: HASH, risk_classes: { 'lookup:call': 'read' } };

describe('GET /v1/connections/:id/changes', () => {
  it('proxies the pending change for the caller', async () => {
    const res = await call('GET', CHANGES);
    expect(res.status).toBe(HTTP_OK);
    const body = ConnectionChangesResponse.parse(await res.json());
    expect(body).toMatchObject({ server_id: SRV_ID, schema_hash: HASH });
    expect(body.changes.map((x) => x.name)).toEqual(['lookup', 'other']);
    expect(getMcpServerChanges).toHaveBeenCalledWith({ userId: USER, connectionId: CONN_ID });
  });

  it('answers 409 listed_connection_not_reviewable for a listed connection', async () => {
    listConnections.mockResolvedValue({
      connections: [conn({ authKind: 'oauth', provider: 'calendar', mcpServerId: SRV_ID })],
    });
    const res = await call('GET', CHANGES);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'listed_connection_not_reviewable' });
    expect(getMcpServerChanges).not.toHaveBeenCalled();
  });

  it("answers 404 for a connection that is not the caller's and 400 for a bad id", async () => {
    listConnections.mockResolvedValue({ connections: [] });
    expect((await call('GET', CHANGES)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', '/v1/connections/nope/changes')).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('POST /v1/connections/:id/changes/approve', () => {
  it('approves the server of the connection with the reviewed hash and classes', async () => {
    const res = await call('POST', APPROVE, approveBody);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({
      id: SRV_ID,
      tools: [{ id: 't1', name: 'acme_lookup', version: 2 }],
    });
    expect(approveMcpServerChange).toHaveBeenCalledWith({
      ...{ userId: USER, serverId: SRV_ID, riskClasses: approveBody.risk_classes },
      expectedSchemaHash: HASH,
    });
  });

  it('answers 409 listed_connection_not_reviewable when the registry refuses a listed server', async () => {
    approveMcpServerChange.mockRejectedValue(
      new ConnectError('listed_server_not_reviewable', Code.FailedPrecondition),
    );
    const res = await call('POST', APPROVE, approveBody);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'listed_connection_not_reviewable' });
  });

  it('answers 409 schema_changed_since_review and 400 for a bad body', async () => {
    approveMcpServerChange.mockRejectedValue(
      new ConnectError('schema_changed_since_review', Code.FailedPrecondition),
    );
    const stale = await call('POST', APPROVE, approveBody);
    expect(stale.status).toBe(HTTP_CONFLICT);
    expect(await stale.json()).toMatchObject({ code: 'schema_changed_since_review' });
    const bad = await call('POST', APPROVE, { expected_schema_hash: 'zz', risk_classes: {} });
    expect(bad.status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('GET /v1/connections change counts', () => {
  const listed = async () =>
    ConnectionList.parse(await (await call('GET', '/v1/connections')).json());

  it('carries pending and paused counts of a custom connection', async () => {
    expect((await listed())[0]).toMatchObject({ pending_changes: 2, paused_tools: 1 });
  });

  it('counts zero for listed and unbound connections without asking the registry', async () => {
    listConnections.mockResolvedValue({
      connections: [conn({ authKind: 'oauth', mcpServerId: SRV_ID }), conn({ mcpServerId: '' })],
    });
    expect(await listed()).toMatchObject([
      { pending_changes: 0, paused_tools: 0 },
      { pending_changes: 0, paused_tools: 0 },
    ]);
    expect(getMcpServerChanges).not.toHaveBeenCalled();
  });

  it('counts zero when the lookup fails', async () => {
    getMcpServerChanges.mockRejectedValue(new ConnectError('boom', Code.Unavailable));
    expect((await listed())[0]).toMatchObject({ pending_changes: 0, paused_tools: 0 });
  });

  const text = async (path: string) => (await call('GET', path)).text();
  const full =
    `[{"id":"${CONN_ID}","name":"Acme","auth_kind":"api_key","host":"mcp.example.com",` +
    `"status":"active","mcp_server_id":"${SRV_ID}","write_enabled":false,"listed_id":"",` +
    `"pending_changes":2,"paused_tools":1,"created_at":"2027-01-15T08:00:00.000Z"}]`;

  it('answers the full items byte for byte without counts=0, an invalid value counting as absent', async () => {
    expect(await text('/v1/connections')).toBe(full);
    expect(await text('/v1/connections?counts=1')).toBe(full);
    expect(await text('/v1/connections?counts=')).toBe(full);
    expect(getMcpServerChanges).toHaveBeenCalledTimes(3);
  });

  it('skips the change lookup and leaves the counts out with counts=0', async () => {
    const res = await call('GET', '/v1/connections?counts=0');
    expect(res.status).toBe(HTTP_OK);
    const items = (await res.json()) as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: CONN_ID, mcp_server_id: SRV_ID, status: 'active' });
    expect(items[0]).not.toHaveProperty('pending_changes');
    expect(items[0]).not.toHaveProperty('paused_tools');
    expect(getMcpServerChanges).not.toHaveBeenCalled();
  });
});
