import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { Agents, BrainAdmin, Threshold, ThresholdChange } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toThresholdChangeJson, toThresholdJson } from './brain-thresholds.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const METHODS = [
  'listThresholds',
  'lockThreshold',
  'unlockThreshold',
  'listThresholdChanges',
] as const;
const rpc = Object.fromEntries(METHODS.map((m) => [m, vi.fn()])) as Record<
  (typeof METHODS)[number],
  ReturnType<typeof vi.fn>
>;
const agents = { getAgent: vi.fn(), listAgents: vi.fn() } as unknown as Client<typeof Agents>;

const thresholdRpc = {
  name: 'minLessonScore',
  value: 0.6,
  floor: 0.3,
  ceiling: 0.9,
  locked: true,
  defaultValue: 0.5,
  reason: 'user lock',
  updatedAt: '2026-11-06T09:30:00Z',
};
const thresholdJson = {
  name: 'minLessonScore',
  value: 0.6,
  floor: 0.3,
  ceiling: 0.9,
  locked: true,
  default_value: 0.5,
  reason: 'user lock',
  updated_at: '2026-11-06T09:30:00Z',
};

function start(withBrain: boolean): Promise<HttpServer> {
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
      ...(withBrain ? { brainAdmin: rpc as unknown as Client<typeof BrainAdmin> } : {}),
    }),
  });
}

let server: HttpServer;
let off: HttpServer;

async function call(
  method: string,
  path: string,
  body?: unknown,
  s: HttpServer = server,
): Promise<[number, unknown]> {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? undefined : (JSON.parse(text) as unknown)];
}

const reject = (code: Code): Promise<never> => Promise.reject(new ConnectError('x', code));

beforeAll(async () => {
  [server, off] = await Promise.all([start(true), start(false)]);
});
afterAll(async () => {
  await Promise.all([server.close(), off.close()]);
});
beforeEach(() => {
  for (const fn of Object.values(rpc)) fn.mockReset();
});

describe('brain threshold routes proxy to BrainAdmin as the caller', () => {
  it('lists thresholds, mapping an empty update time to null', async () => {
    rpc.listThresholds?.mockResolvedValue({
      thresholds: [thresholdRpc, { ...thresholdRpc, locked: false, updatedAt: '' }],
    });
    expect(await call('GET', '/v1/me/brain/thresholds')).toEqual([
      200,
      { thresholds: [thresholdJson, { ...thresholdJson, locked: false, updated_at: null }] },
    ]);
    expect(rpc.listThresholds).toHaveBeenCalledWith({ userId: USER });
  });

  it('locks at the given value, or at the current value without a body or value', async () => {
    rpc.lockThreshold?.mockResolvedValue(thresholdRpc);
    const path = '/v1/me/brain/thresholds/minLessonScore/lock';
    expect(await call('POST', path, { value: 0.7 })).toEqual([200, thresholdJson]);
    expect(rpc.lockThreshold).toHaveBeenLastCalledWith({
      userId: USER,
      name: 'minLessonScore',
      value: 0.7,
    });
    await call('POST', path, {});
    expect(rpc.lockThreshold).toHaveBeenLastCalledWith({ userId: USER, name: 'minLessonScore' });
    expect((await call('POST', path))[0]).toBe(200);
    expect(rpc.lockThreshold).toHaveBeenLastCalledWith({ userId: USER, name: 'minLessonScore' });
  });

  it('unlocks a threshold', async () => {
    rpc.unlockThreshold?.mockResolvedValue({ ...thresholdRpc, locked: false });
    expect(await call('POST', '/v1/me/brain/thresholds/minLessonScore/unlock')).toEqual([
      200,
      { ...thresholdJson, locked: false },
    ]);
    expect(rpc.unlockThreshold).toHaveBeenCalledWith({ userId: USER, name: 'minLessonScore' });
  });

  it('lists changes, serving /changes rather than a threshold named changes', async () => {
    const changeRpc = {
      id: 'c1',
      name: 'minLessonScore',
      oldValue: 0.5,
      newValue: 0.6,
      reason: 'tuned up',
      kind: 'tuned',
      at: '2026-11-06T09:30:00Z',
    };
    rpc.listThresholdChanges?.mockResolvedValue({ changes: [changeRpc] });
    const [status, body] = await call('GET', '/v1/me/brain/thresholds/changes');
    expect([status, body]).toEqual([
      200,
      {
        changes: [
          {
            id: 'c1',
            name: 'minLessonScore',
            old_value: 0.5,
            new_value: 0.6,
            reason: 'tuned up',
            kind: 'tuned',
            at: '2026-11-06T09:30:00Z',
          },
        ],
      },
    ]);
    expect(toThresholdChangeJson(changeRpc as unknown as ThresholdChange)).toEqual(
      (body as { changes: unknown[] }).changes[0],
    );
    expect(rpc.listThresholds).not.toHaveBeenCalled();
    expect(toThresholdJson(thresholdRpc as unknown as Threshold)).toEqual(thresholdJson);
  });

  it('clamps the changes limit to 1..200 and defaults to 50', async () => {
    rpc.listThresholdChanges?.mockResolvedValue({ changes: [] });
    const sent: number[] = [];
    for (const q of ['', '?limit=10', '?limit=0', '?limit=-5', '?limit=5000']) {
      await call('GET', `/v1/me/brain/thresholds/changes${q}`);
      sent.push(rpc.listThresholdChanges?.mock.lastCall?.[0].limit as number);
    }
    expect(sent).toEqual([50, 10, 1, 1, 200]);
    expect(rpc.listThresholdChanges).toHaveBeenLastCalledWith({ userId: USER, limit: 200 });
  });
});

describe('brain threshold route errors', () => {
  it('answers 400 for bad names, bodies and limits without calling BrainAdmin', async () => {
    const bad: [string, string, unknown?][] = [
      ['POST', '/v1/me/brain/thresholds/bad_name/lock'],
      ['POST', '/v1/me/brain/thresholds/bad_name/unlock'],
      ['POST', `/v1/me/brain/thresholds/${'a'.repeat(41)}/lock`],
      ['POST', '/v1/me/brain/thresholds/%E0%A4%A/lock'],
      ['POST', '/v1/me/brain/thresholds/minLessonScore/lock', { value: 'x' }],
      ['POST', '/v1/me/brain/thresholds/minLessonScore/lock', { value: 1, userId: 'other' }],
      ['POST', '/v1/me/brain/thresholds/minLessonScore/lock', '{not json'],
      ['GET', '/v1/me/brain/thresholds/changes?limit=abc'],
      ['GET', '/v1/me/brain/thresholds/changes?limit=1.5'],
    ];
    for (const [method, path, body] of bad) {
      expect([method, path, (await call(method, path, body))[0]]).toEqual([method, path, 400]);
    }
    for (const fn of Object.values(rpc)) expect(fn).not.toHaveBeenCalled();
  });

  it('maps InvalidArgument to 400 and NotFound to 404', async () => {
    const path = '/v1/me/brain/thresholds/unknown/lock';
    rpc.lockThreshold?.mockImplementation(() => reject(Code.NotFound));
    expect(await call('POST', path)).toEqual([404, { code: 'not_found', message: 'not found' }]);
    rpc.lockThreshold?.mockImplementation(() => reject(Code.InvalidArgument));
    expect((await call('POST', path, { value: 99 }))[0]).toBe(400);
    rpc.unlockThreshold?.mockImplementation(() => reject(Code.NotFound));
    expect((await call('POST', '/v1/me/brain/thresholds/unknown/unlock'))[0]).toBe(404);
  });

  it('answers 503 on every threshold route without a BrainAdmin client', async () => {
    const calls: [string, string, unknown?][] = [
      ['GET', '/v1/me/brain/thresholds'],
      ['POST', '/v1/me/brain/thresholds/minLessonScore/lock', { value: 1 }],
      ['POST', '/v1/me/brain/thresholds/minLessonScore/unlock'],
      ['GET', '/v1/me/brain/thresholds/changes?limit=5'],
    ];
    for (const [method, path, body] of calls) {
      expect(await call(method, path, body, off)).toEqual([
        503,
        { code: 'brain_unavailable', message: 'brain unavailable' },
      ]);
    }
  });
});
