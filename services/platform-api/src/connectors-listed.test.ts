import { Code, ConnectError } from '@connectrpc/connect';
import {
  CompleteListedResponse,
  EnableWriteResponse,
  ListedConnectorList,
  StartListedResponse,
} from '@magnet/api-contract';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OTHER, USER, conn } from './connectors-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const START = '/v1/connectors/listed/start';
const COMPLETE = '/v1/connectors/listed/complete';
const ENABLE_WRITE = '/v1/connectors/listed/enable-write';
/** Obviously fake OAuth values; no response or log line may ever contain them. */
const STATE_PREFIX = 'fake-state-';
const CODE = 'fake-auth-code-0001';
const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const LISTED = {
  ...{ id: 'github', name: 'GitHub', toolPrefix: 'github' },
  ...{
    endpoint: 'https://api.githubcopilot.com/mcp/',
    readScopes: ['repo'],
    writeScopes: ['workflow'],
  },
  tools: [{ name: 'get_me', toolset: 'context', riskClass: 'read', description: 'Profile' }],
};

type Row = ReturnType<typeof conn> & { userId: string; writeEnabled: boolean };
type Ids = { userId: string; connectionId: string };
type Pending = Ids & { listedId: string; write: boolean };

/** In-memory registry rows and broker pending states behind the mocked clients. */
const rows: Row[] = [];
const servers: { id: string; userId: string; listedId: string }[] = [];
const pending = new Map<string, Pending>();

const ownRow = (userId: string, id: string) => rows.find((r) => r.userId === userId && r.id === id);

const registry = {
  listListedConnectors: vi.fn(),
  listConnections: vi.fn(),
  createConnection: vi.fn(),
  connectListed: vi.fn(),
  listMcpServers: vi.fn(),
  setConnectionWriteEnabled: vi.fn(),
};

function resetRegistry(): void {
  registry.listListedConnectors.mockReset().mockResolvedValue({ connectors: [LISTED] });
  registry.listConnections
    .mockReset()
    .mockImplementation(({ userId }: { userId: string }) =>
      Promise.resolve({ connections: rows.filter((r) => r.userId === userId) }),
    );
  registry.createConnection.mockReset().mockImplementation((req: Record<string, unknown>) => {
    const row = { ...conn({ ...req, id: ulid(), mcpServerId: '' }), writeEnabled: false } as Row;
    rows.push(row);
    return Promise.resolve(row);
  });
  registry.connectListed.mockReset().mockImplementation((req: Ids & { listedId: string }) => {
    const row = ownRow(req.userId, req.connectionId);
    if (row === undefined)
      return Promise.reject(new ConnectError('unknown connection', Code.NotFound));
    row.mcpServerId = ulid();
    servers.push({ id: row.mcpServerId, userId: req.userId, listedId: req.listedId });
    return Promise.resolve({ id: row.mcpServerId });
  });
  registry.listMcpServers
    .mockReset()
    .mockImplementation(({ userId }: { userId: string }) =>
      Promise.resolve({ servers: servers.filter((s) => s.userId === userId) }),
    );
  registry.setConnectionWriteEnabled
    .mockReset()
    .mockImplementation((req: Ids & { writeEnabled: boolean }) => {
      const row = ownRow(req.userId, req.connectionId);
      if (row !== undefined) row.writeEnabled = req.writeEnabled;
      return Promise.resolve(row);
    });
}

const broker = { startAuthorization: vi.fn(), completeAuthorization: vi.fn() };

/** A broker that binds each state to its user and sets write_enabled on a write completion. */
function resetBroker(): void {
  broker.startAuthorization.mockReset().mockImplementation((req: Pending) => {
    const state = `${STATE_PREFIX}${pending.size}`;
    pending.set(state, { ...req });
    return Promise.resolve({ authorizeUrl: `${AUTHORIZE}?state=${state}` });
  });
  broker.completeAuthorization
    .mockReset()
    .mockImplementation(async (req: Pending & { state: string }) => {
      const p = pending.get(req.state);
      pending.delete(req.state);
      if (p?.userId !== req.userId) {
        throw new ConnectError('state_invalid_or_expired', Code.FailedPrecondition);
      }
      if (p.write) {
        const ids = { userId: p.userId, connectionId: p.connectionId };
        await registry.setConnectionWriteEnabled({ ...ids, writeEnabled: true });
      }
      return { connectionId: p.connectionId, listedId: p.listedId, write: p.write };
    });
}

const logLines: string[] = [];
const logger = createLogger('test', 'debug', { write: (line: string) => logLines.push(line) });
let server: HttpServer;
let base = '';

beforeAll(async () => {
  const deps = {
    ...{ verifier: stubVerifier, userDirectory: stubDirectory({ a: USER, b: OTHER }, USER) },
    ...{ agents: {} as never, pool: { connect: vi.fn() } as unknown as pg.Pool, logger },
    ...{ toolAdmin: registry as never, oauthFlow: broker, webOrigin: 'https://app.example' },
  };
  const opts = { service: 'platform-api', port: 0, host: '127.0.0.1', logger };
  server = await startHttpServer({ ...opts, handler: createRoutes(deps) });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  rows.length = 0;
  servers.length = 0;
  pending.clear();
  logLines.length = 0;
  resetRegistry();
  resetBroker();
});

const call = (method: string, path: string, body?: unknown, token: string | null = 'good-a') =>
  fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** The state the broker issued last, read from its authorize URL. */
const stateOf = (authorizeUrl: string) => new URL(authorizeUrl).searchParams.get('state') ?? '';

async function startGithub(): Promise<StartListedResponse> {
  const res = await call('POST', START, { listed_id: 'github' });
  expect(res.status).toBe(HTTP_OK);
  return StartListedResponse.parse(await res.json());
}

const completeWith = (state: string, token = 'good-a') =>
  call('POST', COMPLETE, { state, code: CODE }, token);

/** Assert no OAuth state or code reached a log line. */
const expectNoSecretsLogged = () => {
  expect(logLines.join('\n')).not.toContain(STATE_PREFIX);
  expect(logLines.join('\n')).not.toContain(CODE);
};

describe('GET /v1/connectors/listed', () => {
  it('returns the catalogue entries from the registry for the caller', async () => {
    const res = await call('GET', '/v1/connectors/listed');
    expect(res.status).toBe(HTTP_OK);
    const [entry] = ListedConnectorList.parse(await res.json());
    expect(entry).toMatchObject({
      id: 'github',
      tool_prefix: 'github',
      write_scopes: ['workflow'],
    });
    expect(entry?.tools).toEqual([
      { name: 'get_me', toolset: 'context', risk_class: 'read', description: 'Profile' },
    ]);
    expect(registry.listListedConnectors).toHaveBeenCalledWith({ userId: USER });
  });
});

describe('POST /v1/connectors/listed/start', () => {
  it("creates an oauth connection and returns the broker's authorize_url (read-only)", async () => {
    const out = await startGithub();
    expect(out.authorize_url).toMatch(new RegExp(`^${AUTHORIZE}\\?state=`));
    expect(registry.createConnection).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, authKind: 'oauth', provider: 'github' }),
    );
    expect(registry.createConnection.mock.calls[0]?.[0]).toMatchObject({
      host: 'api.githubcopilot.com',
    });
    const ids = { userId: USER, connectionId: out.connection_id };
    expect(broker.startAuthorization).toHaveBeenCalledWith({
      ...ids,
      listedId: 'github',
      write: false,
    });
  });

  it('reuses the open connection for the same listed id', async () => {
    const first = await startGithub();
    const second = await startGithub();
    expect(second.connection_id).toBe(first.connection_id);
    expect(registry.createConnection).toHaveBeenCalledTimes(1);
  });

  it('answers 404 for an unknown listed id before creating anything', async () => {
    const res = await call('POST', START, { listed_id: 'nope' });
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(registry.createConnection).not.toHaveBeenCalled();
    expect(broker.startAuthorization).not.toHaveBeenCalled();
  });
});

describe('POST /v1/connectors/listed/complete', () => {
  it('refuses a request without a bearer token', async () => {
    const res = await call('POST', COMPLETE, { state: `${STATE_PREFIX}0`, code: CODE }, null);
    expect(res.status).toBe(HTTP_UNAUTHORIZED);
    expect(broker.completeAuthorization).not.toHaveBeenCalled();
  });

  it("refuses another user's state with a safe 400 and connects nothing", async () => {
    const { authorize_url } = await startGithub();
    const res = await completeWith(stateOf(authorize_url), 'good-b');
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ code: 'authorization_invalid' });
    expect(text).not.toContain(STATE_PREFIX);
    expect(text).not.toContain(CODE);
    expect(broker.completeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OTHER }),
    );
    expect(registry.connectListed).not.toHaveBeenCalled();
    expectNoSecretsLogged();
  });

  it('refuses a caller-sent connection id', async () => {
    const res = await call('POST', COMPLETE, { state: 's', code: CODE, connection_id: ulid() });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(broker.completeAuthorization).not.toHaveBeenCalled();
  });
});

describe('listed connector write sequence', () => {
  it('keeps write off after a read-only sign-in and turns it on only after enable-write', async () => {
    const started = await startGithub();
    const read = await completeWith(stateOf(started.authorize_url));
    expect(read.status).toBe(HTTP_OK);
    const ids = { connectionId: started.connection_id, listedId: 'github', userId: USER };
    expect(CompleteListedResponse.parse(await read.json())).toEqual({
      connection_id: started.connection_id,
      write: false,
    });
    expect(registry.connectListed).toHaveBeenCalledWith(ids);
    expect(ownRow(USER, started.connection_id)?.writeEnabled).toBe(false);

    const enable = await call('POST', ENABLE_WRITE, { connection_id: started.connection_id });
    expect(enable.status).toBe(HTTP_OK);
    const { authorize_url } = EnableWriteResponse.parse(await enable.json());
    expect(broker.startAuthorization).toHaveBeenLastCalledWith({ ...ids, write: true });
    expect(ownRow(USER, started.connection_id)?.writeEnabled).toBe(false);

    const write = await completeWith(stateOf(authorize_url));
    expect(await write.json()).toEqual({ connection_id: started.connection_id, write: true });
    expect(ownRow(USER, started.connection_id)?.writeEnabled).toBe(true);
    expect(registry.connectListed).toHaveBeenCalledTimes(1);
    expectNoSecretsLogged();
  });

  it('reads the connection and server lists together', async () => {
    const started = await startGithub();
    await completeWith(stateOf(started.authorize_url));
    let serversAsked = (): void => undefined;
    const asked = new Promise<void>((r) => (serversAsked = r));
    const listServers = registry.listMcpServers.getMockImplementation();
    registry.listMcpServers.mockImplementationOnce((req: { userId: string }) => {
      serversAsked();
      return listServers?.(req);
    });
    const listConns = registry.listConnections.getMockImplementation();
    // The connection list answers only once the server list was asked for: a serial read hangs.
    registry.listConnections.mockImplementationOnce((req: { userId: string }) =>
      asked.then(() => listConns?.(req)),
    );
    const res = await call('POST', ENABLE_WRITE, { connection_id: started.connection_id });
    expect(res.status).toBe(HTTP_OK);
  });

  it('answers the connection list failure when both lists fail, and 404 over a server failure', async () => {
    const started = await startGithub();
    await completeWith(stateOf(started.authorize_url));
    const enable = (id: string) => call('POST', ENABLE_WRITE, { connection_id: id });
    const serversFail = () =>
      registry.listMcpServers.mockRejectedValueOnce(new ConnectError('bad', Code.Internal));
    registry.listConnections.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    serversFail();
    expect((await enable(started.connection_id)).status).toBe(HTTP_UNAVAILABLE);
    serversFail();
    expect((await enable(ulid())).status).toBe(HTTP_NOT_FOUND);
    serversFail();
    expect((await enable(started.connection_id)).status).toBe(HTTP_BAD_GATEWAY);
    expect(broker.startAuthorization).toHaveBeenCalledTimes(1);
  });

  it("answers 404 to enable-write on another user's connection without calling the broker", async () => {
    const started = await startGithub();
    await completeWith(stateOf(started.authorize_url));
    broker.startAuthorization.mockClear();
    const res = await call(
      'POST',
      ENABLE_WRITE,
      { connection_id: started.connection_id },
      'good-b',
    );
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(broker.startAuthorization).not.toHaveBeenCalled();
  });
});
