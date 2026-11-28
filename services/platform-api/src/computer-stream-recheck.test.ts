import type { Client } from '@connectrpc/connect';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer, UserDirectory } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_RECHECK_MS } from './account-watch.js';
import { signTicket } from './computer.js';
import { createComputerStream } from './computer-stream.js';
import type { Stream } from './stream.js';
import { closeInfo } from './stream-harness.js';
import { stubVerifier } from './test-helpers.js';
import { memoryViewStore } from './view-store-harness.js';

const SECRET = 'recheck-secret';
const USER = ulid();
const AGENT = ulid();
const TTL_S = 600;

let status: string | Error = 'approved';
const ensureUser = vi.fn(() =>
  status instanceof Error
    ? Promise.reject(status)
    : Promise.resolve({ userId: USER, username: 'n', defaultAgentId: '', status }),
);
const computer = {
  getStatus: () =>
    Promise.resolve({
      ...{ vmId: 'vm1', kind: VmKind.SHARED, state: VmState.RUNNING },
      lock: ControlLock.AGENT,
    }),
  getControl: () => Promise.resolve({ lock: ControlLock.AGENT, lockVersion: 1 }),
  async *openStream(requests: AsyncIterable<unknown>) {
    for await (const r of requests) if (r === undefined) yield* [];
  },
} as unknown as Client<typeof Computer>;
const agents = { getAgent: () => Promise.resolve({}) } as unknown as Client<typeof Agents>;
let hub: Stream;
let server: HttpServer;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const logger = createLogger('test', 'silent');
  hub = createComputerStream({
    ...{ verifier: stubVerifier, agents, computer, logger, ticketSecret: SECRET },
    userDirectory: { ensureUser } as unknown as Client<typeof UserDirectory>,
    store: memoryViewStore(),
  });
  server = await startHttpServer({
    ...{ service: 'platform-api', port: 0, host: '127.0.0.1', logger },
    handler: (_req, res) => res.end(),
    onUpgrade: (...args) => hub.onUpgrade(...args),
  });
});

afterAll(async () => {
  await hub.close();
  await server.close();
  vi.useRealTimers();
});

async function view(): Promise<WebSocket> {
  const exp = Math.floor(Date.now() / 1000) + TTL_S;
  const t = signTicket(SECRET, { u: USER, a: AGENT, vm: 'vm1', n: ulid(), exp, s: ulid() });
  const ws = new WebSocket(
    `ws://127.0.0.1:${String(server.port)}/v1/computer/stream?ticket=${encodeURIComponent(t)}`,
    ['binary', 'bearer.good-a'],
  );
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

describe('computer stream account re-check', () => {
  it('keeps a viewer through a lookup error, then closes it 4403 once suspended', async () => {
    const ws = await view();
    const closed = closeInfo(ws);
    status = new Error('registry down');
    ensureUser.mockClear();
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(ensureUser).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    status = 'suspended';
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(await closed).toEqual({ code: 4403, reason: 'account_suspended' });
  });
});
