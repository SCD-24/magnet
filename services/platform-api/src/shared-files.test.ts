import { request } from 'node:http';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import type { SharedFilesService } from './shared-files.js';
import {
  contentDisposition,
  decodeToken,
  encodeToken,
  isSharedFilesRoute,
  rawPath,
  toSharedFileJson,
} from './shared-files-http.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const storage = vi.hoisted(() => ({
  put: vi.fn(),
  usage: vi.fn(() => Promise.resolve(0)),
  get: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('@magnet/db', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  putSharedFileDetailed: storage.put,
  sharedFilesUsage: storage.usage,
  getSharedFile: storage.get,
}));

const USER_A = ulid();
const MIB = 1024 * 1024;
const OVER_LIMIT = 101 * MIB;

describe('route matching', () => {
  it('accepts only the documented method and path pairs', () => {
    expect(isSharedFilesRoute('GET', '/v1/shared-files')).toBe(true);
    expect(isSharedFilesRoute('POST', '/v1/shared-files')).toBe(false);
    expect(isSharedFilesRoute('POST', '/v1/shared-files:move')).toBe(true);
    expect(isSharedFilesRoute('GET', '/v1/shared-files:move')).toBe(false);
    for (const m of ['GET', 'PUT', 'DELETE']) {
      expect(isSharedFilesRoute(m, '/v1/shared-files/a/b.txt')).toBe(true);
    }
    expect(isSharedFilesRoute('PATCH', '/v1/shared-files/a')).toBe(false);
    expect(isSharedFilesRoute('GET', '/v1/shared-files/')).toBe(false);
    expect(isSharedFilesRoute('GET', '/v1/shared-filesx')).toBe(false);
  });

  it('keeps percent-encoded dot segments in the raw path', () => {
    expect(rawPath('/v1/shared-files/%2e%2e/x?limit=2')).toBe('/v1/shared-files/%2e%2e/x');
    expect(rawPath(undefined)).toBe('/');
  });
});

describe('helpers', () => {
  it('round-trips page tokens and rejects forged ones', () => {
    expect(decodeToken(encodeToken('docs/ü.txt'))).toBe('docs/ü.txt');
    expect(decodeToken('not base64!')).toBeNull();
    expect(decodeToken('')).toBeNull();
  });

  it('builds an attachment disposition with ASCII fallback and UTF-8 name', () => {
    const header = contentDisposition('docs/rep"ört.pdf');
    expect(header).toContain('attachment; filename="rep__rt.pdf"');
    expect(header).toContain("filename*=UTF-8''rep%22%C3%B6rt.pdf");
  });

  it('maps updated_by to last_actor', () => {
    const base = {
      id: 'i',
      userId: USER_A,
      path: 'a.txt',
      objectKey: 'k',
      sizeBytes: 3,
      contentType: 'text/plain',
      sha256: 'a'.repeat(64),
      version: 2,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    expect(toSharedFileJson({ ...base, updatedBy: 'platform-api' }).last_actor).toEqual({
      kind: 'user',
      id: USER_A,
    });
    const agent = toSharedFileJson({ ...base, updatedBy: 'agent:01ABC' });
    expect(agent.last_actor).toEqual({ kind: 'agent', id: '01ABC' });
    expect(agent.updated_at).toBe('1970-01-01T00:00:00.000Z');
  });
});

/** Send a request with a raw path (fetch would collapse `%2e%2e`). */
function raw(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; json: Record<string, unknown>; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { authorization: 'Bearer good-a', ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    // A declared length with no body sent: flush headers only; the server must not wait.
    if (headers['content-length'] === undefined || body !== undefined) req.end();
    else req.flushHeaders();
  });
}

function serve(sharedFiles: SharedFilesService | undefined): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A }),
      agents: stubAgents(() => ({})),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      sharedFiles,
    }),
  });
}

// Validation runs before any database or object-store access, so empty fakes suffice here;
// the database paths are covered by shared-files.db.test.ts.
const fake: SharedFilesService = {
  pool: {} as pg.Pool,
  store: {} as SharedFilesService['store'],
  quotaBytes: 10,
};

describe('shared-files routes without storage', () => {
  let server: HttpServer;
  beforeAll(async () => {
    server = await serve(undefined);
  });
  afterAll(async () => {
    await server.close();
  });

  it('answers 503 shared_files_unavailable', async () => {
    const res = await raw(server.port, 'GET', '/v1/shared-files');
    expect(res.status).toBe(503);
    expect(res.json.code).toBe('shared_files_unavailable');
  });

  it('requires authentication', async () => {
    const res = await raw(server.port, 'GET', '/v1/shared-files', { authorization: 'nope' });
    expect(res.status).toBe(401);
  });
});

describe('shared-files request validation', () => {
  let server: HttpServer;
  beforeAll(async () => {
    server = await serve(fake);
  });
  afterAll(async () => {
    await server.close();
  });

  it.each([
    '/v1/shared-files/%2e%2e/x',
    '/v1/shared-files/..%2Fx',
    '/v1/shared-files/a/../b',
    '/v1/shared-files/%2Fetc%2Fpasswd',
    '/v1/shared-files/a%5Cb',
    '/v1/shared-files/a%00b',
    '/v1/shared-files/%E0%A4%A',
  ])('rejects %s with 400 invalid_path on every file verb', async (path) => {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await raw(server.port, method, path, {}, method === 'PUT' ? 'x' : undefined);
      expect([method, res.status, res.json.code]).toEqual([method, 400, 'invalid_path']);
    }
  });

  it('rejects traversal in move and list', async () => {
    const body = (from: string, to: string): string => JSON.stringify({ from, to });
    for (const [from, to] of [
      ['../x', 'y'],
      ['x', '/abs'],
    ] as const) {
      const res = await raw(server.port, 'POST', '/v1/shared-files:move', {}, body(from, to));
      expect([res.status, res.json.code]).toEqual([400, 'invalid_path']);
    }
    const list = await raw(server.port, 'GET', '/v1/shared-files?prefix=../x');
    expect([list.status, list.json.code]).toEqual([400, 'invalid_path']);
  });

  it('rejects malformed list queries, tokens, bodies and If-Match', async () => {
    for (const q of ['limit=0', 'limit=501', 'limit=abc', 'pageToken=%25%25']) {
      const res = await raw(server.port, 'GET', `/v1/shared-files?${q}`);
      expect([q, res.status, res.json.code]).toEqual([q, 400, 'invalid_request']);
    }
    const move = await raw(server.port, 'POST', '/v1/shared-files:move', {}, '{"from":"a"}');
    expect([move.status, move.json.code]).toEqual([400, 'invalid_request']);
    const notJson = await raw(server.port, 'POST', '/v1/shared-files:move', {}, 'nope');
    expect([notJson.status, notJson.json.code]).toEqual([400, 'invalid_request']);
    for (const method of ['PUT', 'DELETE']) {
      const res = await raw(
        server.port,
        method,
        '/v1/shared-files/a.txt',
        { 'if-match': 'abc' },
        method === 'PUT' ? 'x' : undefined,
      );
      expect([method, res.status, res.json.code]).toEqual([method, 400, 'invalid_request']);
    }
  });

  it('answers 413 too_large from Content-Length alone', async () => {
    const res = await raw(server.port, 'PUT', '/v1/shared-files/big.bin', {
      'content-length': String(OVER_LIMIT),
    });
    expect([res.status, res.json.code]).toEqual([413, 'too_large']);
  });

  it('does not route other methods', async () => {
    const res = await raw(server.port, 'PATCH', '/v1/shared-files/a.txt');
    expect(res.status).toBe(404);
  });
});

describe('shared-files upload status', () => {
  let server: HttpServer;
  beforeAll(async () => {
    server = await serve({ ...fake, quotaBytes: MIB });
  });
  afterAll(async () => {
    await server.close();
  });

  it('answers 200 for a replace even when created_at equals updated_at to the millisecond', async () => {
    const at = new Date(1000);
    const file = {
      id: 'i',
      userId: USER_A,
      path: 'a.txt',
      objectKey: 'k',
      sizeBytes: 1,
      contentType: 'text/plain',
      sha256: 'a'.repeat(64),
      version: 4,
      createdAt: at,
      updatedAt: at,
      updatedBy: 'platform-api',
    };
    storage.put.mockResolvedValueOnce({ file, created: false });
    const replaced = await raw(server.port, 'PUT', '/v1/shared-files/a.txt', {}, 'x');
    expect(replaced.status).toBe(200);
    storage.put.mockResolvedValueOnce({ file, created: true });
    const created = await raw(server.port, 'PUT', '/v1/shared-files/a.txt', {}, 'x');
    expect(created.status).toBe(201);
  });
});
