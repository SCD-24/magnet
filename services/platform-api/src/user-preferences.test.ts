import { PutUserPreferences, UserPreferences } from '@magnet/api-contract';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';
import { isUserPreferencesRoute } from './user-preferences.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_TOO_LARGE = 413;
const USER_A = ulid();
const USER_B = ulid();
const OVERSIZED_BODY_CHARS = 5000;

/** In-memory stand-in for runtime.user_preferences, keyed by user, answering the statements the routes run. */
const rows = new Map<string, string>();
let userId = '';
const fakeClient = {
  query: (sql: string, params: string[] = []): Promise<{ rows: unknown[] }> => {
    if (sql.startsWith('SELECT set_config')) userId = params[0] ?? '';
    if (sql.startsWith('SELECT theme')) {
      const theme = rows.get(userId);
      return Promise.resolve({ rows: theme === undefined ? [] : [{ theme }] });
    }
    if (sql.startsWith('INSERT')) rows.set(userId, params[0] ?? '');
    return Promise.resolve({ rows: [] });
  },
  release: (): void => undefined,
};
const pool = { connect: () => Promise.resolve(fakeClient) } as unknown as pg.Pool;

let server: HttpServer;
let base: string;
const call = (method: string, body?: unknown, user = 'a'): Promise<Response> =>
  fetch(`${base}/v1/me/preferences`, {
    method,
    headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents: stubAgents(() => ({})),
      pool,
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => rows.clear());

describe('user preferences routes', () => {
  it('GET reports the auto theme when nothing is stored', async () => {
    const res = await call('GET');
    expect(res.status).toBe(HTTP_OK);
    expect(UserPreferences.parse(await res.json())).toEqual({ theme: 'auto' });
  });

  it('PUT stores the theme that GET reports, for that user only', async () => {
    const res = await call('PUT', { theme: 'dark' });
    expect(res.status).toBe(HTTP_OK);
    expect(UserPreferences.parse(await res.json())).toEqual({ theme: 'dark' });
    expect(await (await call('GET')).json()).toEqual({ theme: 'dark' });
    expect(await (await call('GET', undefined, 'b')).json()).toEqual({ theme: 'auto' });
  });

  it.each([
    ['unknown theme', { theme: 'sepia' }],
    ['missing theme', {}],
    ['unknown key', { theme: 'light', other: 1 }],
    ['non-string theme', { theme: 1 }],
  ])('rejects %s with 400 and stores nothing', async (_name, body) => {
    expect((await call('PUT', body)).status).toBe(HTTP_BAD_REQUEST);
    expect(rows.size).toBe(0);
  });

  it('rejects an oversized body with 413 and stores nothing', async () => {
    const res = await call('PUT', { theme: 'x'.repeat(OVERSIZED_BODY_CHARS) });
    expect(res.status).toBe(HTTP_TOO_LARGE);
    expect(await res.json()).toMatchObject({ code: 'payload_too_large' });
    expect(rows.size).toBe(0);
  });
});

describe('isUserPreferencesRoute', () => {
  it.each([
    ['GET', '/v1/me/preferences', true],
    ['PUT', '/v1/me/preferences', true],
    ['DELETE', '/v1/me/preferences', false],
    ['GET', '/v1/me/preferences/x', false],
    [undefined, '/v1/me/preferences', false],
  ])('%s %s -> %s', (method, path, expected) => {
    expect(isUserPreferencesRoute(method, path)).toBe(expected);
  });
});

describe('PutUserPreferences', () => {
  it('accepts each theme', () => {
    for (const theme of ['auto', 'light', 'dark']) {
      expect(PutUserPreferences.safeParse({ theme }).success).toBe(true);
    }
  });
});
