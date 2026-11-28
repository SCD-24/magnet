import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_RECHECK_MS } from './account-watch.js';
import { createStream } from './stream.js';
import type { Stream } from './stream.js';
import { closeInfo, fakeListener, nextFrame } from './stream-harness.js';
import { stubVerifier } from './test-helpers.js';

let status: string | Error = 'approved';
const ensureUser = vi.fn(() =>
  status instanceof Error
    ? Promise.reject(status)
    : Promise.resolve({ userId: 'u1', username: 'n', defaultAgentId: '', status }),
);
let stream: Stream;
let server: HttpServer;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const logger = createLogger('test', 'silent');
  stream = createStream({
    verifier: stubVerifier,
    userDirectory: { ensureUser } as unknown as Client<typeof UserDirectory>,
    pool: {} as pg.Pool,
    logger,
    listenClientFactory: () => fakeListener() as unknown as pg.Client,
  });
  server = await startHttpServer({
    ...{ service: 'platform-api', port: 0, host: '127.0.0.1', logger },
    handler: (_req, res) => res.end(),
    onUpgrade: stream.onUpgrade,
  });
});

afterAll(async () => {
  await stream.close();
  await server.close();
  vi.useRealTimers();
});

async function login(): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/stream`);
  await new Promise((resolve) => ws.once('open', resolve));
  const ready = nextFrame(ws);
  ws.send(JSON.stringify({ type: 'auth', token: 'good-a' }));
  expect((await ready).type).toBe('ready');
  return ws;
}

describe('stream account re-check', () => {
  it('keeps an open socket through a lookup error, then closes it 4403 once suspended', async () => {
    status = 'approved';
    const ws = await login();
    const closed = closeInfo(ws);
    const frames: unknown[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d))));
    status = new Error('registry down');
    ensureUser.mockClear();
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(ensureUser).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    status = 'suspended';
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(await closed).toEqual({ code: 4403, reason: 'account_suspended' });
    expect(frames).toContainEqual({ type: 'error', code: 'account_suspended' });
  });
});
