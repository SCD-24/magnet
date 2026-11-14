/** Room endpoints: authentication and request validation (no database needed). */
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER = '01J00000000000000000000USR';
const AGENT = '01J0000000000000000000AGNT';
const ROOM = '01J00000000000000000000RM1';
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;

describe('room endpoints (validation)', () => {
  let server: HttpServer;
  let base = '';

  beforeAll(async () => {
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER }, USER),
        agents: stubAgents(() => ({})),
        // Validation failures answer before the pool is touched.
        pool: {} as pg.Pool,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.close());

  const call = (method: string, path: string, body?: unknown, auth = true): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        ...(auth ? { authorization: 'Bearer good-a' } : {}),
        'content-type': 'application/json',
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const codeOf = async (res: Response): Promise<string> =>
    ((await res.json()) as { code: string }).code;

  it('requires authentication on every route', async () => {
    const requests: [string, string][] = [
      ['GET', '/v1/rooms'],
      ['POST', '/v1/rooms'],
      ['GET', `/v1/rooms/${ROOM}`],
      ['PATCH', `/v1/rooms/${ROOM}`],
      ['PUT', `/v1/rooms/${ROOM}/members/${AGENT}`],
      ['DELETE', `/v1/rooms/${ROOM}/members/${AGENT}`],
    ];
    for (const [method, path] of requests) {
      expect((await call(method, path, undefined, false)).status).toBe(HTTP_UNAUTHORIZED);
    }
  });

  it('does not route unsupported methods', async () => {
    for (const [method, path] of [
      ['DELETE', '/v1/rooms'],
      ['PUT', `/v1/rooms/${ROOM}`],
      ['PATCH', `/v1/rooms/${ROOM}/members/${AGENT}`],
      ['GET', `/v1/rooms/${ROOM}/members/${AGENT}`],
    ]) {
      expect((await call(method as string, path as string)).status).toBe(HTTP_NOT_FOUND);
    }
  });

  it('rejects malformed ids with 400 invalid_id', async () => {
    const bad: [string, string, unknown][] = [
      ['GET', '/v1/rooms/nope', undefined],
      ['PATCH', '/v1/rooms/nope', { title: 'x', expected_version: 1 }],
      ['DELETE', '/v1/rooms/nope', undefined],
      ['PUT', `/v1/rooms/nope/members/${AGENT}`, { wake: 'all' }],
      ['PUT', `/v1/rooms/${ROOM}/members/nope`, { wake: 'all' }],
      ['DELETE', `/v1/rooms/nope/members/${AGENT}`, undefined],
      ['DELETE', `/v1/rooms/${ROOM}/members/nope`, undefined],
    ];
    for (const [method, path, body] of bad) {
      const res = await call(method, path, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(await codeOf(res)).toBe('invalid_id');
    }
  });

  it('rejects bad list parameters', async () => {
    const token = await call('GET', '/v1/rooms?pageToken=zz');
    expect(await codeOf(token)).toBe('invalid_page_token');
    const limit = await call('GET', '/v1/rooms?limit=0');
    expect(await codeOf(limit)).toBe('invalid_limit');
    const agent = await call('GET', '/v1/rooms?agent_id=zz');
    expect(agent.status).toBe(HTTP_BAD_REQUEST);
    expect(await codeOf(agent)).toBe('invalid_id');
  });

  it('rejects invalid create bodies with field errors', async () => {
    const valid = { title: 'Team', agent_ids: [AGENT] };
    const bodies: [unknown, string][] = [
      [{ ...valid, title: '' }, 'title'],
      [{ ...valid, title: 'x'.repeat(81) }, 'title'],
      [{ ...valid, agent_ids: [] }, 'agent_ids'],
      [{ ...valid, agent_ids: [AGENT, AGENT] }, 'agent_ids'],
      [{ ...valid, agent_ids: Array.from({ length: 9 }, (_, i) => `a${String(i)}`) }, 'agent_ids'],
      [{ ...valid, lead_agent_id: 'other' }, 'lead_agent_id'],
      [{ ...valid, wake: 'sometimes' }, 'wake'],
      [{ ...valid, extra: 1 }, 'body'],
    ];
    for (const [body, field] of bodies) {
      const res = await call('POST', '/v1/rooms', body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      const json = (await res.json()) as { code: string; fields: Record<string, string[]> };
      expect(json.code).toBe('invalid_argument');
      expect(Object.keys(json.fields)).toContain(field);
    }
    expect((await call('POST', '/v1/rooms', '{not json')).status).toBe(HTTP_BAD_REQUEST);
  });

  it('rejects invalid update and member bodies', async () => {
    const patch = `/v1/rooms/${ROOM}`;
    for (const body of [
      {},
      { title: 'x' },
      { expected_version: 0 },
      { archived: 'yes', expected_version: 1 },
    ]) {
      const res = await call('PATCH', patch, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(await codeOf(res)).toBe('invalid_argument');
    }
    const put = `/v1/rooms/${ROOM}/members/${AGENT}`;
    for (const body of [{}, { wake: 'never' }, { wake: 'all', extra: 1 }]) {
      const res = await call('PUT', put, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(await codeOf(res)).toBe('invalid_argument');
    }
  });
});
