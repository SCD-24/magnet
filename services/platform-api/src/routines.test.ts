/** Routines endpoints: authentication and request validation (no database needed). */
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER = '01J00000000000000000000USR';
const AGENT = '01J0000000000000000000AGNT';
const ROUTINE = '01J0000000000000000000RTN1';
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_PAYLOAD_TOO_LARGE = 413;

describe('routines endpoints (validation)', () => {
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
  const valid = {
    name: 'n',
    kind: 'schedule',
    cron: '0 9 * * *',
    timezone: 'Europe/Berlin',
    prompt: 'p',
  };

  it('requires authentication on every route', async () => {
    const requests: [string, string][] = [
      ['GET', `/v1/agents/${AGENT}/routines`],
      ['POST', `/v1/agents/${AGENT}/routines`],
      ['PATCH', `/v1/routines/${ROUTINE}`],
      ['DELETE', `/v1/routines/${ROUTINE}`],
      ['GET', `/v1/routines/${ROUTINE}/runs`],
    ];
    for (const [method, path] of requests) {
      expect((await call(method, path, undefined, false)).status).toBe(HTTP_UNAUTHORIZED);
    }
  });

  it('rejects malformed ids with 400 invalid_id', async () => {
    for (const [method, path] of [
      ['GET', '/v1/agents/nope/routines'],
      ['POST', '/v1/agents/nope/routines'],
      ['PATCH', '/v1/routines/nope'],
      ['DELETE', '/v1/routines/nope'],
      ['GET', '/v1/routines/nope/runs'],
    ] as const) {
      const body = method === 'POST' ? valid : method === 'PATCH' ? { name: 'x' } : undefined;
      const res = await call(method, path, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(await codeOf(res)).toBe('invalid_id');
    }
  });

  it('rejects bad list parameters', async () => {
    const after = await call('GET', `/v1/agents/${AGENT}/routines?after=zz`);
    expect(await codeOf(after)).toBe('invalid_after');
    const limit = await call('GET', `/v1/agents/${AGENT}/routines?limit=0`);
    expect(await codeOf(limit)).toBe('invalid_limit');
  });

  it('rejects bad run history parameters', async () => {
    const path = `/v1/routines/${ROUTINE}/runs`;
    expect(await codeOf(await call('GET', `${path}?after=zz`))).toBe('invalid_after');
    expect(await codeOf(await call('GET', `${path}?limit=0`))).toBe('invalid_limit');
    expect(await codeOf(await call('GET', `${path}?limit=x`))).toBe('invalid_limit');
  });

  it('rejects non-GET methods on the run history', async () => {
    const res = await call('POST', `/v1/routines/${ROUTINE}/runs`, {});
    expect(res.status).toBe(HTTP_NOT_FOUND);
  });

  it('rejects invalid create bodies with field errors', async () => {
    const path = `/v1/agents/${AGENT}/routines`;
    const bodies: [unknown, string][] = [
      [{ ...valid, cron: 'not a cron' }, 'cron'],
      [{ ...valid, timezone: 'Mars/Base' }, 'timezone'],
      [{ ...valid, cron: undefined }, 'cron'],
      [{ ...valid, kind: 'event' }, 'event_filter'],
      [{ ...valid, extra: 1 }, 'body'],
      [{ ...valid, agent_id: '01J0000000000000000000OTHR' }, 'agent_id'],
      [{ ...valid, prompt: 'é'.repeat(9000) }, 'prompt'],
      [{ ...valid, name: '' }, 'name'],
      [{ ...valid, delivery: 'email' }, 'delivery'],
      [{ ...valid, delivery: 'room' }, 'delivery_room_id'],
    ];
    for (const [body, field] of bodies) {
      const res = await call('POST', path, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      const json = (await res.json()) as { code: string; fields: Record<string, string[]> };
      expect(json.code).toBe('invalid_argument');
      expect(Object.keys(json.fields)).toContain(field);
    }
    expect((await call('POST', path, '{not json')).status).toBe(HTTP_BAD_REQUEST);
  });

  it('rejects invalid update bodies', async () => {
    const path = `/v1/routines/${ROUTINE}`;
    const bodies = [{}, { kind: 'event' }, { cron: 'bad' }, { expected_version: -1 }];
    for (const body of [...bodies, { delivery: 'email' }, { delivery: 'room' }]) {
      const res = await call('PATCH', path, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(await codeOf(res)).toBe('invalid_argument');
    }
  });

  it('rejects an oversized body', async () => {
    const res = await call('POST', `/v1/agents/${AGENT}/routines`, 'x'.repeat(100_000));
    expect(res.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
  });
});
