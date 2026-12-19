import type { Client } from '@connectrpc/connect';
import type { UserSecretRow } from '@magnet/db';
import type { ToolAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

export const USER = ulid();
export const OTHER = ulid();
export const URL_OK = 'https://Mcp.Example.com:8443/rpc';
export const HASH = 'abc123';
/** An obviously fake pasted key; no response or log line may ever contain it. */
export const KEY = 'fake-pasted-key-0001';
export const CONN_ID = ulid();
export const SRV_ID = ulid();
export const IDS = { userId: USER, connectionId: CONN_ID };

/** One user_secret row of `userId`. */
export function secret(userId: string, over: Partial<UserSecretRow>): UserSecretRow {
  const now = new Date();
  return {
    ...{ id: ulid(), user_id: userId, name: 'tok', host: 'mcp.example.com', scheme: 'bearer' },
    ...{ header: null, username: null, status: 'set', reason: null, requested_by_agent: null },
    ...{ task_id: null, created_at: now, updated_at: now, set_at: now },
    ...{
      path_prefixes: [],
      agent_ids: [],
      unscoped_default: false,
      respect_existing_auth: false,
      injections: [],
      ask_each_time: false,
      allow_unattended: false,
    },
    ...over,
  };
}

/** One connection row as the registry returns it (no key, no vault ref). */
export const conn = (over: Record<string, unknown> = {}) => ({
  ...{ id: CONN_ID, name: 'Acme', authKind: 'api_key', host: 'mcp.example.com' },
  ...{ provider: 'custom_mcp', scopes: [], status: 'active', mcpServerId: '' },
  createdAt: { seconds: 1_800_000_000n, nanos: 0 },
  ...over,
});

/** Assert each mock was first called after the one before it. */
export const expectInOrder = (...mocks: ReturnType<typeof vi.fn>[]) => {
  const order = mocks.map((m) => m.mock.invocationCallOrder[0] ?? 0);
  expect(order).toEqual([...order].sort((a, b) => a - b));
};

/** A pool whose clients answer the user_secret list with the rows of the user in `$1`. */
function secretsPool(secrets: UserSecretRow[]): pg.Pool {
  return {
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
}

/** The mocked ToolAdmin and ConnectionCredentials methods. */
type ConnectorMocks = Record<
  | 'previewMcpServer'
  | 'registerMcpServer'
  | 'listMcpServers'
  | 'createConnection'
  | 'listConnections'
  | 'setConnectionStatus'
  | 'disconnectMcpServer'
  | 'putApiKey'
  | 'deleteCredential',
  Mock
>;
/** The mocks plus the recorded secrets and log lines, a request helper and the key assertion. */
type ConnectorsServer = ConnectorMocks & {
  secrets: UserSecretRow[];
  logLines: string[];
  call: (method: string, path: string, body?: unknown, token?: string) => Promise<Response>;
  expectNoKey: (text: string) => void;
};

const mocks = (): ConnectorMocks => ({
  ...{ previewMcpServer: vi.fn(), registerMcpServer: vi.fn(), listMcpServers: vi.fn() },
  ...{ createConnection: vi.fn(), listConnections: vi.fn(), setConnectionStatus: vi.fn() },
  ...{ disconnectMcpServer: vi.fn(), putApiKey: vi.fn(), deleteCredential: vi.fn() },
});

/** Default answers: one previewed tool, one registered tool, the caller's bound connection. */
function resetMocks(m: ReturnType<typeof mocks>): void {
  m.previewMcpServer.mockReset().mockResolvedValue({
    schemaHash: HASH,
    tools: [
      {
        ...{ name: 'search', description: 'Find', inputSchemaJson: '{"type":"object"}' },
        ...{ lintFindings: ['x'], annotationsJson: '', proposedClass: 'spend' },
      },
    ],
  });
  m.registerMcpServer.mockReset().mockResolvedValue({
    id: 'srv1',
    tools: [{ toolId: 't1', version: 2, name: 'acme_search' }],
  });
  m.listMcpServers.mockReset().mockResolvedValue({ servers: [] });
  m.createConnection.mockReset().mockResolvedValue(conn());
  m.listConnections
    .mockReset()
    .mockImplementation(({ userId }: { userId: string }) =>
      Promise.resolve({ connections: userId === USER ? [conn({ mcpServerId: SRV_ID })] : [] }),
    );
  for (const f of [m.setConnectionStatus, m.disconnectMcpServer, m.putApiKey, m.deleteCredential]) {
    f.mockReset().mockResolvedValue({});
  }
}

/** Registers the hooks that serve createRoutes with mocked registry and broker; call at top level. */
export function useConnectorsServer(): ConnectorsServer {
  const m = mocks();
  const secrets: UserSecretRow[] = [];
  const logLines: string[] = [];
  const logger = createLogger('test', 'debug', { write: (line: string) => logLines.push(line) });
  const { putApiKey, deleteCredential, ...tools } = m;
  const deps = {
    ...{ verifier: stubVerifier, userDirectory: stubDirectory({ a: USER, b: OTHER }, USER) },
    ...{ agents: {} as never, pool: secretsPool(secrets), logger },
    toolAdmin: tools as unknown as Client<typeof ToolAdmin>,
    /** The oauth-broker ConnectionCredentials client; not part of RoutesDeps, so untyped here. */
    connectionCredentials: { putApiKey, deleteCredential },
    webOrigin: 'https://app.example',
  };
  let server: HttpServer;
  let base = '';
  beforeAll(async () => {
    const opts = { service: 'platform-api', port: 0, host: '127.0.0.1', logger };
    server = await startHttpServer({ ...opts, handler: createRoutes(deps) });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    secrets.length = 0;
    secrets.push(secret(USER, {}));
    resetMocks(m);
    logLines.length = 0;
  });
  const call = (method: string, path: string, body?: unknown, token = 'good-a') =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** Assert the pasted key is in neither the response text nor any log line. */
  const expectNoKey = (text: string) => {
    expect(text).not.toContain(KEY);
    expect(logLines.join('\n')).not.toContain(KEY);
  };
  return { ...m, secrets, logLines, call, expectNoKey };
}
