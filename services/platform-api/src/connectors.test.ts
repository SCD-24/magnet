import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  ConnectorListItem,
  PreviewConnectorResponse,
  RegisterConnectorResponse,
} from '@magnet/api-contract';
import type { UserSecretRow } from '@magnet/db';
import type { ToolAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const USER = ulid();
const OTHER = ulid();
const URL_OK = 'https://Mcp.Example.com:8443/rpc';
const HASH = 'abc123';

const secrets: UserSecretRow[] = [];

function secret(userId: string, over: Partial<UserSecretRow>): UserSecretRow {
  const now = new Date();
  return {
    ...{ id: ulid(), user_id: userId, name: 'tok', host: 'mcp.example.com', scheme: 'bearer' },
    ...{ header: null, username: null, status: 'set', reason: null, requested_by_agent: null },
    ...{ task_id: null, created_at: now, updated_at: now, set_at: now },
    ...over,
  };
}

/** A pool whose clients answer the user_secret list with the rows of the user in `$1`. */
const pool = {
  connect: () => {
    const query = vi.fn((sql: string, p: string[] = []) => {
      const rows = sql.includes('runtime.user_secret')
        ? secrets.filter((r) => r.user_id === p[0])
        : [];
      return Promise.resolve({ rows, rowCount: rows.length });
    });
    return Promise.resolve({ query, release: vi.fn() });
  },
} as unknown as pg.Pool;

const previewMcpServer = vi.fn();
const registerMcpServer = vi.fn();
const listMcpServers = vi.fn();
const toolAdmin = {
  previewMcpServer,
  registerMcpServer,
  listMcpServers,
} as unknown as Client<typeof ToolAdmin>;

let server: HttpServer;
let base: string;

const call = (method: string, path: string, body?: unknown, token = 'good-a'): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const registerBody = (over: Record<string, unknown> = {}) => ({
  url: URL_OK,
  prefix: 'acme',
  credential_handle: 'user.tok',
  expected_schema_hash: HASH,
  risk_classes: { search: 'read' },
  ...over,
});

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER, b: OTHER }, USER),
      agents: {} as never,
      pool,
      toolAdmin,
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  secrets.length = 0;
  secrets.push(secret(USER, {}));
  previewMcpServer.mockReset().mockResolvedValue({
    schemaHash: HASH,
    tools: [
      {
        ...{ name: 'search', description: 'Find', inputSchemaJson: '{"type":"object"}' },
        ...{ lintFindings: ['x'], annotationsJson: '', proposedClass: 'spend' },
      },
    ],
  });
  registerMcpServer.mockReset().mockResolvedValue({
    id: 'srv1',
    tools: [{ toolId: 't1', version: 2, name: 'acme_search' }],
  });
  listMcpServers.mockReset().mockResolvedValue({ servers: [] });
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
