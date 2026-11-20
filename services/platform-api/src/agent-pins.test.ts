import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { PIN_MAX_CHARS_EACH } from '@magnet/api-contract/retrieval';
import type { Agents, KnowledgeAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import type { RoutesDeps } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const AGENT = ulid();
const PIN = ulid();
const FILE = '../../etc/passwd';

const getAgent = vi.fn();
const listPins = vi.fn();
const createPin = vi.fn();
const setPinTrusted = vi.fn();
const refreshPin = vi.fn();
const deletePin = vi.fn();
const knowledgeAdmin = {
  listPins,
  createPin,
  setPinTrusted,
  refreshPin,
  deletePin,
} as unknown as Client<typeof KnowledgeAdmin>;
const agents = { getAgent, listAgents: vi.fn() } as unknown as Client<typeof Agents>;

const pin = {
  id: PIN,
  title: 'Notes',
  sourcePath: '',
  chars: 5,
  trusted: false,
  changed: false,
  pinnedAt: '2025-01-01T00:00:00Z',
};
const json = { ...pin, sourcePath: null };

function start(extra: Partial<RoutesDeps>): Promise<HttpServer> {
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
      ...extra,
    }),
  });
}

let on: HttpServer;
let flagOff: HttpServer;
let noClient: HttpServer;
const collection = (id = AGENT): string => `/v1/agents/${id}/pins`;
const one = (id = AGENT, pid = PIN): string => `${collection(id)}/${pid}`;

async function call(
  method: string,
  path: string,
  body?: unknown,
  s: HttpServer = on,
): Promise<[number, unknown]> {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? undefined : (JSON.parse(text) as unknown)];
}

const reject = (code: Code, message: string): Promise<never> =>
  Promise.reject(new ConnectError(message, code));

beforeAll(async () => {
  on = await start({ knowledgeAdmin, nativeDevelopment: true });
  flagOff = await start({ knowledgeAdmin, nativeDevelopment: false });
  noClient = await start({ nativeDevelopment: true });
});
afterAll(async () => {
  await Promise.all([on.close(), flagOff.close(), noClient.close()]);
});
beforeEach(() => {
  for (const m of [getAgent, listPins, createPin, setPinTrusted, refreshPin, deletePin]) {
    m.mockReset();
  }
  getAgent.mockResolvedValue({});
});

describe('agent pin routes', () => {
  it('lists the pins with the characters used and allowed', async () => {
    listPins.mockResolvedValue({ pins: [pin], usedChars: 5, maxChars: 48_000 });
    const [status, body] = await call('GET', collection());
    expect([status, body]).toEqual([200, { pins: [json], usedChars: 5, maxChars: 48_000 }]);
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
    expect(listPins).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
  });

  it('pins a file by its path, forwarded untouched, and answers 201 with the source path', async () => {
    createPin.mockResolvedValue({ ...pin, sourcePath: FILE });
    const [status, body] = await call('POST', collection(), { path: FILE });
    expect([status, body]).toEqual([201, { ...pin, sourcePath: FILE }]);
    expect(createPin).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      source: { case: 'path', value: FILE },
    });
  });

  it('accepts a text of the longest allowed size', async () => {
    createPin.mockResolvedValue(pin);
    const text = ' '.repeat(PIN_MAX_CHARS_EACH);
    const [status] = await call('POST', collection(), { title: 'Notes', text });
    expect(status).toBe(201);
    expect(createPin).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      source: { case: 'text', value: { title: 'Notes', text } },
    });
  });

  it('refuses a body that is not a path or a title with a text, naming the fields', async () => {
    const [status, body] = await call('POST', collection(), { path: FILE, title: 'x' });
    expect(status).toBe(400);
    expect(body).toMatchObject({ code: 'invalid_body' });
    expect(createPin).not.toHaveBeenCalled();
  });

  it('trusts a pin', async () => {
    setPinTrusted.mockResolvedValue({ ...pin, trusted: true });
    const [status, body] = await call('PATCH', one(), { trusted: true });
    expect([status, body]).toEqual([200, { ...json, trusted: true }]);
    expect(setPinTrusted).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      pinId: PIN,
      trusted: true,
    });
  });

  it('refreshes a pin', async () => {
    refreshPin.mockResolvedValue(pin);
    const [status, body] = await call('POST', `${one()}/refresh`);
    expect([status, body]).toEqual([200, json]);
    expect(refreshPin).toHaveBeenCalledWith({ userId: USER, agentId: AGENT, pinId: PIN });
  });

  it('removes a pin', async () => {
    deletePin.mockResolvedValue({});
    const [status, body] = await call('DELETE', one());
    expect([status, body]).toEqual([204, undefined]);
    expect(deletePin).toHaveBeenCalledWith({ userId: USER, agentId: AGENT, pinId: PIN });
  });

  it('answers 404 before any memory-engine call for an agent that is not the caller’s', async () => {
    getAgent.mockImplementation(() => reject(Code.NotFound, 'no'));
    const answers = [
      await call('GET', collection()),
      await call('POST', collection(), { path: 'a.md' }),
      await call('PATCH', one(), { trusted: true }),
      await call('POST', `${one()}/refresh`),
      await call('DELETE', one()),
    ];
    expect(answers.map(([s]) => s)).toEqual([404, 404, 404, 404, 404]);
    for (const m of [listPins, createPin, setPinTrusted, refreshPin, deletePin]) {
      expect(m).not.toHaveBeenCalled();
    }
  });

  it('refuses an agent id that is not a ULID', async () => {
    const [status, body] = await call('GET', collection('nope'));
    expect([status, body]).toMatchObject([400, { code: 'invalid_id' }]);
  });
});

describe('agent pin errors', () => {
  it.each([
    [Code.ResourceExhausted, 'pin_limit', 409],
    [Code.InvalidArgument, 'pin_too_large', 413],
    [Code.NotFound, 'pin_source_missing', 404],
    [Code.NotFound, 'pin_not_found', 404],
    [Code.FailedPrecondition, 'pin_unreadable', 422],
  ])('maps %s %s to %s', async (code, message, httpStatus) => {
    createPin.mockImplementation(() => reject(code, message));
    const [status, body] = await call('POST', collection(), { path: 'a.md' });
    expect([status, body]).toMatchObject([httpStatus, { code: message }]);
  });

  it('answers 503 for object_store_unavailable and 502 for another failure', async () => {
    listPins.mockImplementationOnce(() => reject(Code.Unavailable, 'object_store_unavailable'));
    expect((await call('GET', collection()))[0]).toBe(503);
    listPins.mockImplementationOnce(() => reject(Code.Internal, 'boom'));
    expect((await call('GET', collection()))[0]).toBe(502);
  });

  it('answers 404 not_found when retrieval is off or the service is unknown', async () => {
    listPins.mockImplementationOnce(() => reject(Code.FailedPrecondition, 'retrieval_off'));
    expect(await call('GET', collection())).toEqual([
      404,
      { code: 'not_found', message: 'not found' },
    ]);
    listPins.mockImplementationOnce(() => reject(Code.Unimplemented, 'x'));
    expect((await call('GET', collection()))[0]).toBe(404);
  });

  it('answers 404 without any call while the flag is off, and 503 without a client', async () => {
    expect((await call('GET', collection(), undefined, flagOff))[0]).toBe(404);
    expect(getAgent).not.toHaveBeenCalled();
    expect(listPins).not.toHaveBeenCalled();
    expect((await call('GET', collection(), undefined, noClient))[0]).toBe(503);
  });
});
