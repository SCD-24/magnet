import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ChannelLinks } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const AGENT = ulid();
const IDENT = ulid();
const fns = {
  previewLinkCode: vi.fn(),
  confirmLinkCode: vi.fn(),
  listChannelIdentities: vi.fn(),
  unlinkChannelIdentity: vi.fn(),
  setDefaultNotificationIdentity: vi.fn(),
  getAgentNotificationPrefs: vi.fn(),
  setAgentNotificationPrefs: vi.fn(),
};
const channels = fns as unknown as Client<typeof ChannelLinks>;
const verifier: Verifier = {
  async verify(input) {
    const id = await stubVerifier.verify(input);
    const nowSec = Math.floor(Date.now() / 1000);
    if ((input ?? '').includes('good-stale')) {
      return { ...id, acr: 'stepup', authTime: nowSec - 600 };
    }
    return (input ?? '').includes('good-up') ? { ...id, acr: 'stepup', authTime: nowSec } : id;
  },
};
let server: HttpServer;
let base: string;

const call = (method: string, path: string, body?: unknown, user = 'a'): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function start(withChannels: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier,
      userDirectory: stubDirectory({ a: USER, up: USER, stale: USER }),
      agents: stubAgents(() => ({})),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      channels: withChannels ? channels : undefined,
    }),
  });
}

beforeAll(async () => {
  server = await start(true);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  for (const f of Object.values(fns)) f.mockReset();
});

const reject = (code: Code, msg = 'x'): Promise<never> =>
  Promise.reject(new ConnectError(msg, code));

describe('channel links', () => {
  it('rejects confirm without step-up', async () => {
    const res = await call('POST', '/v1/channel-links/confirm', { code: 'ABCD2345' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: 'step_up_required', message: expect.any(String) });
    expect(fns.confirmLinkCode).not.toHaveBeenCalled();
  });

  it('rejects confirm with a stale step-up auth_time', async () => {
    const res = await call('POST', '/v1/channel-links/confirm', { code: 'ABCD2345' }, 'stale');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: 'step_up_required', message: expect.any(String) });
    expect(fns.confirmLinkCode).not.toHaveBeenCalled();
  });

  it('confirms with step-up, normalizing the code', async () => {
    fns.confirmLinkCode.mockResolvedValue({
      identity: { id: IDENT, kind: 'slack', display: 'd', address: 'a', isDefaultNotify: false },
    });
    const res = await call('POST', '/v1/channel-links/confirm', { code: 'abcd-23 45' }, 'up');
    expect(res.status).toBe(200);
    expect(fns.confirmLinkCode).toHaveBeenCalledWith({ userId: USER, code: 'ABCD2345' });
  });

  it('rejects malformed codes', async () => {
    const res = await call('POST', '/v1/channel-links/preview', { code: 'ILOU' });
    expect(res.status).toBe(400);
  });

  it('maps already_linked and code_expired to 409, NotFound to 404', async () => {
    fns.confirmLinkCode.mockImplementationOnce(() => reject(Code.AlreadyExists, 'already_linked'));
    const body = { code: 'ABCD2345' };
    const a = await call('POST', '/v1/channel-links/confirm', body, 'up');
    expect([a.status, await a.json()]).toEqual([
      409,
      { code: 'already_linked', message: expect.any(String) },
    ]);
    fns.confirmLinkCode.mockImplementationOnce(() =>
      reject(Code.FailedPrecondition, 'code_expired'),
    );
    const b = await call('POST', '/v1/channel-links/confirm', body, 'up');
    expect([b.status, await b.json()]).toEqual([
      409,
      { code: 'code_expired', message: expect.any(String) },
    ]);
    fns.previewLinkCode.mockImplementationOnce(() => reject(Code.NotFound));
    expect((await call('POST', '/v1/channel-links/preview', body)).status).toBe(404);
  });

  it.each([
    [Code.Unavailable, 503, '5'],
    [Code.DeadlineExceeded, 503, '5'],
    [Code.Internal, 502, null],
  ])('maps registry %s to HTTP %s with Retry-After %s', async (code, status, retryAfter) => {
    fns.listChannelIdentities.mockImplementationOnce(() => reject(code));
    const res = await call('GET', '/v1/channel-identities');
    expect([res.status, res.headers.get('retry-after')]).toEqual([status, retryAfter]);
    expect(await res.json()).toEqual({
      code: 'registry_unavailable',
      message: 'registry unavailable',
    });
  });

  it('paginates identities', async () => {
    fns.listChannelIdentities.mockResolvedValue({ identities: [], nextPageToken: 'n' });
    const res = await call('GET', '/v1/channel-identities?pageSize=2&pageToken=t');
    expect(await res.json()).toEqual({ identities: [], nextPageToken: 'n' });
    expect(fns.listChannelIdentities).toHaveBeenCalledWith({
      userId: USER,
      pageSize: 2,
      pageToken: 't',
    });
    expect((await call('GET', '/v1/channel-identities?pageSize=0')).status).toBe(400);
  });

  it('unlinks and sets default', async () => {
    fns.unlinkChannelIdentity.mockResolvedValue({});
    fns.setDefaultNotificationIdentity.mockResolvedValue({});
    expect((await call('DELETE', `/v1/channel-identities/${IDENT}`)).status).toBe(200);
    expect((await call('POST', `/v1/channel-identities/${IDENT}/default`)).status).toBe(200);
    expect((await call('DELETE', '/v1/channel-identities/nope')).status).toBe(400);
  });
});

describe('notification prefs', () => {
  const path = `/v1/agents/${AGENT}/notification-prefs`;
  const good = {
    quietStartMin: 60,
    quietEndMin: 120,
    timezone: 'Europe/Paris',
    batchWindowSecs: 300,
  };

  it('rejects invalid prefs with field errors', async () => {
    const bads = [
      { ...good, quietEndMin: null },
      { ...good, quietStartMin: 1440 },
      { ...good, timezone: 'Mars/Base' },
      { ...good, batchWindowSecs: 5 },
    ];
    for (const b of bads) {
      const res = await call('PUT', path, b);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { fields: object }).fields).toBeDefined();
    }
    expect(fns.setAgentNotificationPrefs).not.toHaveBeenCalled();
  });

  it('saves valid prefs', async () => {
    fns.setAgentNotificationPrefs.mockResolvedValue({ prefs: good });
    const res = await call('PUT', path, good);
    expect(await res.json()).toEqual(good);
  });

  it('answers 404 for a foreign agent', async () => {
    fns.getAgentNotificationPrefs.mockImplementation(() => reject(Code.NotFound));
    expect((await call('GET', path)).status).toBe(404);
  });
});

describe('without a registry client', () => {
  it('answers 503', async () => {
    const s = await start(false);
    const res = await fetch(`http://127.0.0.1:${s.port}/v1/channel-identities`, {
      headers: { authorization: 'Bearer good-a' },
    });
    expect(res.status).toBe(503);
    await s.close();
  });
});
