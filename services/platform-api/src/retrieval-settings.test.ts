import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { Agents, KnowledgeAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import type { RoutesDeps } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const PATH = '/v1/me/retrieval';

const getRetrieval = vi.fn();
const putEmbeddingSetting = vi.fn();
const knowledgeAdmin = { getRetrieval, putEmbeddingSetting } as unknown as Client<
  typeof KnowledgeAdmin
>;
const agents = { getAgent: vi.fn(), listAgents: vi.fn() } as unknown as Client<typeof Agents>;

const info = {
  enabled: true,
  setting: { embeddings: 'custom', provider: 'openai', model: 'embed-1', version: 3 },
  deploymentModel: 'deploy-model',
  effectiveModel: 'embed-1',
  indexed: { memory: 1, history: 2, files: 3, skills: 4 },
  pending: 5,
  embedded: 6,
};
const status = {
  embedding: { embeddings: 'custom', provider: 'openai', model: 'embed-1', version: 3 },
  deploymentModel: 'deploy-model',
  effectiveModel: 'embed-1',
  indexed: { memory: 1, history: 2, files: 3, skills: 4 },
  pending: 5,
  embedded: 6,
};

function start(extra: Partial<RoutesDeps>): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      ...extra,
    }),
  });
}

let on: HttpServer;
let flagOff: HttpServer;
let noClient: HttpServer;

async function call(
  s: HttpServer,
  method: string,
  body?: unknown,
  user = 'a',
): Promise<[number, unknown]> {
  const res = await fetch(`http://127.0.0.1:${s.port}${PATH}`, {
    method,
    headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? undefined : (JSON.parse(text) as unknown)];
}

const reject = (code: Code, message = 'x'): Promise<never> =>
  Promise.reject(new ConnectError(message, code));

beforeAll(async () => {
  [on, flagOff, noClient] = await Promise.all([
    start({ knowledgeAdmin, nativeDevelopment: true }),
    start({ knowledgeAdmin }),
    start({ nativeDevelopment: true }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), flagOff.close(), noClient.close()]);
});
beforeEach(() => {
  getRetrieval.mockReset().mockResolvedValue(info);
  putEmbeddingSetting.mockReset().mockResolvedValue(info);
});

describe('retrieval routes', () => {
  it('answers 404 and calls nothing while the flag is off', async () => {
    const put = { setting: { embeddings: 'off' }, version: 0 };
    for (const [method, body] of [['GET'], ['PUT', put]] as const) {
      expect(await call(flagOff, method, body)).toEqual([
        404,
        { code: 'not_found', message: 'not found' },
      ]);
    }
    expect(getRetrieval).not.toHaveBeenCalled();
    expect(putEmbeddingSetting).not.toHaveBeenCalled();
  });

  it('gets the status as the caller and maps empty names back', async () => {
    expect(await call(on, 'GET')).toEqual([200, status]);
    expect(getRetrieval).toHaveBeenCalledWith({ userId: USER_A });
    getRetrieval.mockResolvedValue({
      ...info,
      setting: { embeddings: 'off', provider: '', model: '', version: 0 },
      deploymentModel: '',
      effectiveModel: '',
    });
    const [code, body] = await call(on, 'GET');
    expect(code).toBe(200);
    expect(body).toMatchObject({
      embedding: { embeddings: 'off', version: 0 },
      deploymentModel: null,
      effectiveModel: null,
    });
    expect((body as typeof status).embedding).not.toHaveProperty('provider');
  });

  it('puts the setting with the version and answers the new status', async () => {
    const body = {
      setting: { embeddings: 'custom', provider: 'openai', model: 'embed-1' },
      version: 2,
    };
    expect(await call(on, 'PUT', body)).toEqual([200, status]);
    expect(putEmbeddingSetting).toHaveBeenCalledWith({
      userId: USER_A,
      setting: { embeddings: 'custom', provider: 'openai', model: 'embed-1', version: 0 },
      expectedVersion: 2,
    });
    await call(on, 'PUT', { setting: { embeddings: 'default' }, version: 0 });
    expect(putEmbeddingSetting).toHaveBeenLastCalledWith({
      userId: USER_A,
      setting: { embeddings: 'default', provider: '', model: '', version: 0 },
      expectedVersion: 0,
    });
  });

  it('answers 409 version_conflict for a stale version', async () => {
    putEmbeddingSetting.mockImplementation(() => reject(Code.Aborted, 'version_conflict'));
    const [code, body] = await call(on, 'PUT', { setting: { embeddings: 'off' }, version: 1 });
    expect([code, (body as { code: string }).code]).toEqual([409, 'version_conflict']);
  });

  it('refuses a bad body with 400 naming the fields, calling nothing', async () => {
    const bad = [
      { setting: { embeddings: 'custom' }, version: 1 },
      { setting: { embeddings: 'off' }, version: 1, userId: USER_B },
      { setting: { embeddings: 'off' } },
    ];
    const bodies = await Promise.all(bad.map((b) => call(on, 'PUT', b)));
    expect(bodies.map(([code]) => code)).toEqual([400, 400, 400]);
    expect(bodies.map(([, b]) => (b as { code: string }).code)).toEqual([
      'invalid_body',
      'invalid_body',
      'invalid_body',
    ]);
    expect((bodies[1]?.[1] as { message: string }).message).toContain('userId');
    expect((bodies[2]?.[1] as { message: string }).message).toContain('version');
    expect(putEmbeddingSetting).not.toHaveBeenCalled();
  });

  it('answers 503 without a client', async () => {
    const put = { setting: { embeddings: 'off' }, version: 0 };
    for (const [method, sent] of [['GET'], ['PUT', put]] as const) {
      const [code, body] = await call(noClient, method, sent);
      expect([code, (body as { code: string }).code]).toEqual([503, 'retrieval_unavailable']);
    }
  });

  it('answers 404 when the engine has retrieval off or no KnowledgeAdmin', async () => {
    const put = { setting: { embeddings: 'off' }, version: 0 };
    for (const err of [
      () => reject(Code.FailedPrecondition, 'retrieval_off'),
      () => reject(Code.Unimplemented),
    ]) {
      getRetrieval.mockImplementation(err);
      putEmbeddingSetting.mockImplementation(err);
      expect((await call(on, 'GET'))[0]).toBe(404);
      expect((await call(on, 'PUT', put))[0]).toBe(404);
    }
  });

  it('maps other upstream failures to 503 and 502', async () => {
    getRetrieval.mockImplementation(() => reject(Code.Unavailable));
    expect((await call(on, 'GET'))[0]).toBe(503);
    getRetrieval.mockImplementation(() => reject(Code.Internal));
    expect((await call(on, 'GET'))[0]).toBe(502);
    getRetrieval.mockImplementation(() => reject(Code.FailedPrecondition, 'other'));
    expect((await call(on, 'GET'))[0]).toBe(502);
  });

  it('only ever sends the session user id, whatever the request names', async () => {
    await call(on, 'GET', undefined, 'b');
    await call(on, 'PUT', { setting: { embeddings: 'off' }, version: 0 }, 'b');
    expect(getRetrieval).toHaveBeenCalledWith({ userId: USER_B });
    expect(putEmbeddingSetting.mock.calls[0]?.[0]).toMatchObject({ userId: USER_B });
    expect(
      JSON.stringify([...getRetrieval.mock.calls, ...putEmbeddingSetting.mock.calls]),
    ).not.toContain(USER_A);
  });
});
