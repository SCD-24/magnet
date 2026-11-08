import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { MemoryRecordSchema } from '@magnet/guard-proto';
import type { Agents, MemoryAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const AGENT = ulid();
const MEMORY = ulid();
const MARKUP = '<img src=x onerror="alert(1)"> & <b>bold</b> "quoted" `code` \u2603';

const getAgent = vi.fn();
const listMemories = vi.fn();
const createMemory = vi.fn();
const updateMemory = vi.fn();
const deleteMemory = vi.fn();
const memoryAdmin = {
  listMemories,
  createMemory,
  updateMemory,
  deleteMemory,
} as unknown as Client<typeof MemoryAdmin>;
const agents = {
  getAgent,
  listAgents: () => Promise.resolve({ agents: [], nextPageToken: '' }),
} as unknown as Client<typeof Agents>;

const record = {
  id: MEMORY,
  agentId: AGENT,
  scope: 'private',
  kind: 'fact',
  content: 'likes tea',
  trust: 'trusted',
  source: 'user',
  version: 1,
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
};
const json = {
  id: MEMORY,
  kind: 'fact',
  content: 'likes tea',
  trust: 'trusted',
  source: 'user',
  version: 1,
  created_at: '2025-01-01T00:00:00.000Z',
  updated_at: '2025-01-01T00:00:00.000Z',
};

function start(withMemory: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      memoryAdmin: withMemory ? memoryAdmin : undefined,
    }),
  });
}

let server: HttpServer;
let off: HttpServer;
const base = (s: HttpServer): string => `http://127.0.0.1:${s.port}`;
const collection = (id = AGENT): string => `/v1/agents/${id}/memories`;
const one = (id = AGENT, mid = MEMORY): string => `${collection(id)}/${mid}`;

async function call(
  method: string,
  path: string,
  body?: unknown,
  s: HttpServer = server,
): Promise<[number, unknown, Response]> {
  const res = await fetch(`${base(s)}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? undefined : (JSON.parse(text) as unknown), res];
}

const reject = (code: Code, msg = 'x'): Promise<never> =>
  Promise.reject(new ConnectError(msg, code));

beforeAll(async () => {
  server = await start(true);
  off = await start(false);
});
afterAll(async () => {
  await server.close();
  await off.close();
});
beforeEach(() => {
  for (const m of [getAgent, listMemories, createMemory, updateMemory, deleteMemory]) m.mockReset();
  getAgent.mockResolvedValue({});
});

describe('GET /v1/agents/{id}/memories', () => {
  it('lists one page with the next page token', async () => {
    listMemories.mockResolvedValue({ items: [record], nextPageToken: 'tok' });
    const [status, body] = await call('GET', `${collection()}?limit=10&pageToken=abc`);
    expect([status, body]).toEqual([200, { items: [json], nextPageToken: 'tok' }]);
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
    expect(listMemories).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      pageSize: 10,
      pageToken: 'abc',
    });
  });

  it('omits nextPageToken on the last page and defaults the page size', async () => {
    listMemories.mockResolvedValue({ items: [], nextPageToken: '' });
    expect(await call('GET', collection()).then(([s, b]) => [s, b])).toEqual([200, { items: [] }]);
    expect(listMemories.mock.calls[0]?.[0]).toMatchObject({ pageSize: 0, pageToken: '' });
  });

  it('caps the page size at 100 and rejects a bad limit', async () => {
    listMemories.mockResolvedValue({ items: [], nextPageToken: '' });
    await call('GET', `${collection()}?limit=5000`);
    expect(listMemories.mock.calls[0]?.[0]).toMatchObject({ pageSize: 100 });
    for (const bad of ['0', '-1', 'x', '1.5']) {
      const [status, body] = await call('GET', `${collection()}?limit=${bad}`);
      expect([status, body]).toEqual([
        400,
        { code: 'invalid_body', message: 'invalid query parameters: limit' },
      ]);
    }
  });

  it('maps an invalid page token to 400', async () => {
    listMemories.mockImplementation(() => reject(Code.InvalidArgument, 'invalid page_token'));
    const [status, body] = await call('GET', `${collection()}?pageToken=zzz`);
    expect([status, body]).toEqual([400, { code: 'invalid_body', message: 'invalid page_token' }]);
  });

  it('rejects a malformed agent id', async () => {
    const [status, body] = await call('GET', collection('nope'));
    expect([status, body]).toEqual([400, { code: 'invalid_id', message: 'invalid agent id' }]);
    expect(getAgent).not.toHaveBeenCalled();
    expect(listMemories).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown or foreign agent without calling memory', async () => {
    getAgent.mockImplementation(() => reject(Code.NotFound));
    const [status, body] = await call('GET', collection());
    expect([status, body]).toEqual([404, { code: 'not_found', message: 'agent not found' }]);
    expect(listMemories).not.toHaveBeenCalled();
  });

  it('answers 503 when the registry is unavailable', async () => {
    getAgent.mockImplementation(() => reject(Code.Unavailable));
    const [status, body] = await call('GET', collection());
    expect([status, body]).toEqual([
      503,
      { code: 'registry_unavailable', message: 'registry unavailable' },
    ]);
  });

  it('answers 503 memory_unavailable when memory-engine is unreachable', async () => {
    listMemories.mockImplementation(() => reject(Code.Unavailable));
    const [status, body, res] = await call('GET', collection());
    expect([status, body]).toEqual([
      503,
      { code: 'memory_unavailable', message: 'memory unavailable' },
    ]);
    expect(res.headers.get('retry-after')).toBe('5');
  });

  it('requires a bearer token', async () => {
    const res = await fetch(`${base(server)}${collection()}`);
    expect(res.status).toBe(401);
  });
});

describe('POST /v1/agents/{id}/memories', () => {
  it('creates a memory and answers 201', async () => {
    createMemory.mockResolvedValue(record);
    const [status, body] = await call('POST', collection(), { kind: 'fact', content: 'likes tea' });
    expect([status, body]).toEqual([201, json]);
    expect(createMemory).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      kind: 'fact',
      content: 'likes tea',
    });
  });

  it('round-trips markup content byte for byte', async () => {
    createMemory.mockImplementation((r: { content: string }) =>
      Promise.resolve({ ...record, content: r.content }),
    );
    const [status, body] = await call('POST', collection(), { kind: 'fact', content: MARKUP });
    expect(status).toBe(201);
    expect((body as { content: string }).content).toBe(MARKUP);
    expect((createMemory.mock.calls[0]?.[0] as { content: string }).content).toBe(MARKUP);
  });

  it('rejects bad bodies with 400 invalid_body', async () => {
    const bad: unknown[] = [
      {},
      { kind: 'fact' },
      { kind: 'nope', content: 'x' },
      { kind: 'fact', content: '   ' },
      { kind: 'fact', content: 'x'.repeat(2001) },
      { kind: 'fact', content: 'x', trust: 'trusted' },
      '{not json',
    ];
    for (const body of bad) {
      const [status, res] = await call('POST', collection(), body);
      expect(status).toBe(400);
      expect((res as { code: string }).code).toBe('invalid_body');
    }
    expect(createMemory).not.toHaveBeenCalled();
  });

  it('answers 413 for an oversized body', async () => {
    const [status, body] = await call('POST', collection(), {
      kind: 'fact',
      content: 'x'.repeat(40_000),
    });
    expect([status, (body as { code: string }).code]).toEqual([413, 'payload_too_large']);
  });

  it('answers 409 memory_limit_reached at the cap', async () => {
    createMemory.mockImplementation(() => reject(Code.ResourceExhausted, 'memory_limit_reached'));
    const [status, body] = await call('POST', collection(), { kind: 'fact', content: 'x' });
    expect(status).toBe(409);
    expect((body as { code: string }).code).toBe('memory_limit_reached');
  });

  it('answers 404 for another user’s agent', async () => {
    getAgent.mockImplementation(() => reject(Code.NotFound));
    const [status] = await call('POST', collection(), { kind: 'fact', content: 'x' });
    expect(status).toBe(404);
    expect(createMemory).not.toHaveBeenCalled();
  });
});

describe('PATCH /v1/agents/{id}/memories/{memoryId}', () => {
  it('edits kind and content under the expected version', async () => {
    updateMemory.mockResolvedValue({ ...record, kind: 'goal', content: 'y', version: 2 });
    const [status, body] = await call('PATCH', one(), {
      expected_version: 1,
      kind: 'goal',
      content: 'y',
    });
    expect([status, body]).toEqual([200, { ...json, kind: 'goal', content: 'y', version: 2 }]);
    expect(updateMemory).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      memoryId: MEMORY,
      expectedVersion: 1,
      kind: 'goal',
      content: 'y',
    });
  });

  it('sends only the fields that were given', async () => {
    updateMemory.mockResolvedValue({ ...record, version: 2 });
    await call('PATCH', one(), { expected_version: 1, content: MARKUP });
    const sent = updateMemory.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent.content).toBe(MARKUP);
    expect('kind' in sent).toBe(false);
  });

  it('rejects bodies without a version or a change', async () => {
    for (const body of [
      {},
      { content: 'y' },
      { expected_version: 1 },
      { expected_version: 0, content: 'y' },
    ]) {
      const [status, res] = await call('PATCH', one(), body);
      expect(status).toBe(400);
      expect((res as { code: string }).code).toBe('invalid_body');
    }
    expect(updateMemory).not.toHaveBeenCalled();
  });

  it('rejects a malformed memory id', async () => {
    const [status, body] = await call('PATCH', one(AGENT, 'nope'), {
      expected_version: 1,
      content: 'y',
    });
    expect([status, body]).toEqual([400, { code: 'invalid_id', message: 'invalid memory id' }]);
  });

  it('answers 409 version_conflict carrying the current memory', async () => {
    updateMemory.mockImplementation(() =>
      Promise.reject(
        new ConnectError('version_conflict', Code.Aborted, undefined, [
          { desc: MemoryRecordSchema, value: { ...record, version: 3, content: 'newer' } },
        ]),
      ),
    );
    const [status, body] = await call('PATCH', one(), { expected_version: 1, content: 'y' });
    expect(status).toBe(409);
    expect(body).toMatchObject({
      code: 'version_conflict',
      memory: { ...json, version: 3, content: 'newer' },
    });
  });

  it('answers 409 without a memory when the conflict carries no detail', async () => {
    updateMemory.mockImplementation(() => reject(Code.Aborted));
    const [status, body] = await call('PATCH', one(), { expected_version: 1, content: 'y' });
    expect([status, (body as { code: string }).code]).toEqual([409, 'version_conflict']);
  });

  it('answers 404 for a missing memory or one of another agent', async () => {
    updateMemory.mockImplementation(() => reject(Code.NotFound, 'not_found'));
    const [status, body] = await call('PATCH', one(), { expected_version: 1, content: 'y' });
    expect([status, (body as { code: string }).code]).toEqual([404, 'not_found']);
    expect(updateMemory.mock.calls[0]?.[0]).toMatchObject({ agentId: AGENT, memoryId: MEMORY });
  });
});

describe('DELETE /v1/agents/{id}/memories/{memoryId}', () => {
  it('deletes and answers 204 with no body', async () => {
    deleteMemory.mockResolvedValue({});
    const [status, body] = await call('DELETE', one());
    expect([status, body]).toEqual([204, undefined]);
    expect(deleteMemory).toHaveBeenCalledWith({ userId: USER, agentId: AGENT, memoryId: MEMORY });
  });

  it('answers 404 for a missing memory or one of another agent', async () => {
    deleteMemory.mockImplementation(() => reject(Code.NotFound, 'not_found'));
    const [status, body] = await call('DELETE', one());
    expect([status, (body as { code: string }).code]).toEqual([404, 'not_found']);
  });

  it('answers 404 for another user’s agent without calling memory', async () => {
    getAgent.mockImplementation(() => reject(Code.NotFound));
    const [status] = await call('DELETE', one());
    expect(status).toBe(404);
    expect(deleteMemory).not.toHaveBeenCalled();
  });

  it('answers 502 memory_unavailable on an unexpected upstream failure', async () => {
    deleteMemory.mockImplementation(() => reject(Code.Internal));
    const [status, body] = await call('DELETE', one());
    expect([status, (body as { code: string }).code]).toEqual([502, 'memory_unavailable']);
  });
});

describe('without MEMORY_ENGINE_URL', () => {
  it('answers 503 memory_unavailable on every memory route', async () => {
    const down = { code: 'memory_unavailable', message: 'memory unavailable' };
    const calls: [string, string, unknown?][] = [
      ['GET', collection()],
      ['POST', collection(), { kind: 'fact', content: 'x' }],
      ['PATCH', one(), { expected_version: 1, content: 'y' }],
      ['DELETE', one()],
    ];
    for (const [method, path, body] of calls) {
      const [status, res] = await call(method, path, body, off);
      expect([status, res]).toEqual([503, down]);
    }
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('still serves other routes', async () => {
    const res = await fetch(`${base(off)}/v1/agents`, {
      headers: { authorization: 'Bearer good-a' },
    });
    expect(res.status).toBe(200);
  });
});

describe('route matching', () => {
  it('does not claim other methods or paths', async () => {
    for (const [method, path] of [
      ['PUT', collection()],
      ['PATCH', collection()],
      ['GET', one()],
      ['POST', one()],
      ['DELETE', collection()],
      ['GET', `${collection()}/${MEMORY}/extra`],
    ] as const) {
      const [status] = await call(method, path);
      expect([method, path, status]).toEqual([method, path, 404]);
    }
  });
});
