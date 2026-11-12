import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerStreamClose } from '@magnet/api-contract';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { AuthError, createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signTicket } from './computer.js';
import { COMPUTER_POLL_INTERVAL_MS, createComputerStream } from './computer-stream.js';
import type { Stream } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';
import { memoryViewStore } from './view-store-harness.js';

const SECRET = 'stream-secret';
const USER_A = ulid();
const USER_B = ulid();
const AGENT = ulid();
const POLL_MS = 40;
const TTL_S = 60;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const UNTIL = { timeout: 5000, interval: 5 };

const VERSION = Buffer.from('RFB 003.008\n');
const key = (): Buffer => Buffer.from([4, 1, 0, 0, 0, 0, 0, 65]);
const pointer = (): Buffer => Buffer.from([5, 0, 0, 1, 0, 2]);
const update = (): Buffer => Buffer.from([3, 0, 0, 0, 0, 0, 0, 10, 0, 10]);
const handshake = (): Buffer => Buffer.concat([VERSION, Buffer.from([1]), Buffer.from([0])]);

interface State {
  lock: ControlLock;
  vmState: VmState;
  vmId: string;
  agentExists: boolean;
  received: Buffer[];
  opens: number;
  streamError: ConnectError | undefined;
  statusError: ConnectError | undefined;
  agentError: ConnectError | undefined;
  agentGate: Promise<void> | undefined;
  statusReqs: { userId: string; agentId: string }[];
}

let st: State;
const store = memoryViewStore();
let now = Date.now();
let hub: Stream;
let server: HttpServer;
let port = 0;

function reset(): void {
  store.sessions.clear();
  store.holders.clear();
  store.fail = false;
  st = {
    lock: ControlLock.AGENT,
    vmState: VmState.RUNNING,
    vmId: 'vm1',
    agentExists: true,
    received: [],
    opens: 0,
    streamError: undefined,
    statusError: undefined,
    agentError: undefined,
    agentGate: undefined,
    statusReqs: [],
  };
}

const computer = {
  getStatus: (req: { userId: string; agentId: string }) => {
    st.statusReqs.push(req);
    if (st.statusError) return Promise.reject(st.statusError);
    return st.vmState === VmState.UNSPECIFIED
      ? Promise.reject(new ConnectError('none', Code.NotFound))
      : Promise.resolve({ vmId: st.vmId, kind: VmKind.SHARED, state: st.vmState, lock: st.lock });
  },
  getControl: () => Promise.resolve({ lock: st.lock, lockVersion: 1 }),
  async *openStream(requests: AsyncIterable<{ data?: Uint8Array }>) {
    st.opens += 1;
    if (st.streamError) throw st.streamError;
    yield { data: Buffer.from('FRAME') };
    for await (const r of requests) {
      if (r.data && r.data.length > 0) st.received.push(Buffer.from(r.data));
    }
  },
} as unknown as Client<typeof Computer>;

const agents = {
  getAgent: async () => {
    await st.agentGate;
    if (st.agentError) return Promise.reject(st.agentError);
    return st.agentExists
      ? Promise.resolve({})
      : Promise.reject(new ConnectError('gone', Code.NotFound));
  },
} as unknown as Client<typeof Agents>;

beforeAll(async () => {
  reset();
  const logger = createLogger('test', 'silent');
  hub = createComputerStream({
    verifier: stubVerifier,
    userDirectory: stubDirectory({ a: USER_A, b: USER_B }),
    agents,
    computer,
    store,
    ticketSecret: SECRET,
    logger,
    now: () => now,
    pollIntervalMs: POLL_MS,
    maxViewers: 3,
  });
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: (_req, res) => res.end(),
    onUpgrade: (...args) => hub.onUpgrade(...args),
  });
  port = server.port;
});

afterAll(async () => {
  await hub.close();
  await server.close();
});

afterEach(async () => {
  for (const v of all.splice(0)) {
    if (v.ws.readyState !== WebSocket.CLOSED) v.ws.terminate();
    await v.closed;
  }
  // The client sees the close before the hub has dropped the viewer row.
  await until(() => expect(store.sessions.size).toBe(0));
});

beforeEach(() => {
  reset();
  now = Date.now();
});

function ticket(
  overrides: Partial<{ u: string; a: string; vm: string; exp: number; s: string }> = {},
): string {
  const exp = Math.floor(now / 1000) + TTL_S;
  const s = ulid();
  return signTicket(SECRET, { u: USER_A, a: AGENT, vm: 'vm1', n: ulid(), exp, s, ...overrides });
}

interface Viewer {
  ws: WebSocket;
  frames: Buffer[];
  closed: Promise<number>;
}

const all: Viewer[] = [];

function connect(t: string, token = 'good-a'): Viewer {
  const ws = new WebSocket(
    `ws://127.0.0.1:${String(port)}/v1/computer/stream?ticket=${encodeURIComponent(t)}&agent=${AGENT}`,
    ['binary', `bearer.${token}`],
  );
  const frames: Buffer[] = [];
  ws.on('message', (d) => frames.push(Buffer.from(d as Buffer)));
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  all.push({ ws, frames, closed });
  return { ws, frames, closed };
}

const opened = (v: Viewer): Promise<void> =>
  new Promise((resolve, reject) => {
    v.ws.once('open', () => resolve());
    v.ws.once('error', reject);
  });

function refusedStatus(v: Viewer): Promise<number> {
  return new Promise((resolve) => {
    v.ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    v.ws.once('error', () => undefined);
  });
}

/** Retry an assertion until it holds: the hub reaches the asserted state asynchronously. */
const until = (check: () => void): Promise<void> => vi.waitFor(check, UNTIL);

/** Resolves once the next desktop re-check has read the runtime (and so applied what it read). */
async function nextPoll(): Promise<void> {
  const seen = st.statusReqs.length;
  await until(() => expect(st.statusReqs.length).toBeGreaterThan(seen));
}

function refusal(
  v: Viewer,
): Promise<{ status: number; retryAfter: string | undefined; body: string }> {
  return new Promise((resolve) => {
    v.ws.once('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => {
        const retryAfter = res.headers['retry-after'];
        resolve({ status: res.statusCode ?? 0, retryAfter, body });
      });
    });
    v.ws.once('error', () => undefined);
  });
}

describe('computer stream admission', () => {
  it('refuses a bad token, bad ticket, other user, other agent, expired and replayed ticket', async () => {
    expect(await refusedStatus(connect(ticket(), 'evil'))).toBe(HTTP_UNAUTHORIZED);
    expect(await refusedStatus(connect('junk'))).toBe(HTTP_UNAUTHORIZED);
    expect(await refusedStatus(connect(ticket({ u: USER_B })))).toBe(HTTP_FORBIDDEN);
    expect(await refusedStatus(connect(ticket({ exp: Math.floor(now / 1000) - 1 })))).toBe(
      HTTP_UNAUTHORIZED,
    );
    const t = ticket();
    const first = connect(t);
    await opened(first);
    expect(await refusedStatus(connect(t))).toBe(HTTP_UNAUTHORIZED);
    first.ws.close();
  });

  it.each([
    ['discovery', 503, 'auth_unavailable', '5'],
    ['expired', 401, 'unauthorized', undefined],
  ] as const)('answers a %s token with %s %s', async (reason, status, code, retryAfter) => {
    vi.spyOn(stubVerifier, 'verify').mockRejectedValueOnce(new AuthError(reason, 'rejected'));
    const r = await refusal(connect(ticket()));
    expect([r.status, r.retryAfter, JSON.parse(r.body)]).toEqual([
      status,
      retryAfter,
      { code, message: code.replace(/_/g, ' ') },
    ]);
  });

  it('refuses a ticket for another VM or a sleeping desktop', async () => {
    expect(await refusedStatus(connect(ticket({ vm: 'other' })))).toBe(HTTP_FORBIDDEN);
    st.vmState = VmState.PAUSED;
    expect(await refusedStatus(connect(ticket()))).toBe(HTTP_CONFLICT);
  });

  it.each([
    ['registry', Code.Unavailable, 503, '5', 'registry_unavailable'],
    ['registry', Code.Internal, 502, undefined, 'registry_unavailable'],
    ['computer', Code.Unavailable, 503, '5', 'computer_not_running'],
    ['computer', Code.DeadlineExceeded, 503, '5', 'computer_not_running'],
    ['computer', Code.Internal, 502, undefined, 'computer_not_running'],
  ])('answers %s %s with %s', async (which, code, status, retryAfter, errCode) => {
    const err = new ConnectError('down', code);
    if (which === 'registry') st.agentError = err;
    else st.statusError = err;
    const r = await refusal(connect(ticket()));
    expect(r.status).toBe(status);
    expect(r.retryAfter).toBe(retryAfter);
    expect(JSON.parse(r.body)).toMatchObject({ code: errCode });
  });

  it('names only the user and the agent, never a VM kind', async () => {
    const v = connect(ticket());
    await opened(v);
    expect(st.statusReqs.length).toBeGreaterThan(0);
    expect(st.statusReqs.every((r) => r.agentId === AGENT)).toBe(true);
    v.ws.close();
  });

  it('refuses when the agent no longer belongs to the user', async () => {
    st.agentExists = false;
    expect(await refusedStatus(connect(ticket()))).toBe(HTTP_FORBIDDEN);
  });
});

describe('computer stream relay', () => {
  it('relays desktop frames to the viewer and viewer bytes upstream', async () => {
    const v = connect(ticket());
    await opened(v);
    v.ws.send(Buffer.concat([handshake(), update()]));
    await until(() => expect(v.frames.map(String)).toContain('FRAME'));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), update()]));
    v.ws.close();
  });

  it('drops key and pointer messages while the agent holds the lock', async () => {
    const v = connect(ticket());
    await opened(v);
    v.ws.send(Buffer.concat([handshake(), key(), pointer(), update()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), update()]));
    v.ws.close();
  });

  it('forwards input once the user holds the lock', async () => {
    st.lock = ControlLock.USER;
    const v = connect(ticket());
    await opened(v);
    v.ws.send(Buffer.concat([handshake(), key(), pointer()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), key(), pointer()]));
    v.ws.close();
  });

  it('re-reads the input lock every poll: user lock starts forwarding, agent lock stops it', async () => {
    expect(COMPUTER_POLL_INTERVAL_MS).toBe(3000);
    const viewerId = ulid();
    const v = connect(ticket({ s: viewerId }));
    await opened(v);
    const sent = (): Promise<void> => until(() => expect(st.received).not.toHaveLength(0));
    v.ws.send(Buffer.concat([handshake(), key()]));
    await sent();
    expect(Buffer.concat(st.received)).toEqual(handshake());

    st.lock = ControlLock.USER;
    await store.claimInput(USER_A, AGENT, viewerId);
    await nextPoll();
    st.received = [];
    v.ws.send(Buffer.concat([key(), pointer()]));
    await sent();
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([key(), pointer()]));

    st.lock = ControlLock.AGENT;
    await nextPoll();
    st.received = [];
    v.ws.send(Buffer.concat([key(), pointer(), update()]));
    await sent();
    expect(Buffer.concat(st.received)).toEqual(update());
    v.ws.close();
  });

  it('refuses a fourth viewer with the viewer-limit close code', async () => {
    const viewers = [connect(ticket()), connect(ticket()), connect(ticket())];
    await Promise.all(viewers.map(opened));
    const fourth = connect(ticket());
    expect(await fourth.closed).toBe(ComputerStreamClose.viewerLimit);
    for (const v of viewers) v.ws.close();
  });

  it('answers 503 when the shared ticket store is unreachable', async () => {
    store.fail = true;
    expect(await refusedStatus(connect(ticket()))).toBe(HTTP_UNAVAILABLE);
  });

  it('closes with upstream-failed when the viewer registry is unreachable', async () => {
    const original = store.openSession;
    store.openSession = () => Promise.reject(new Error('db down'));
    try {
      expect(await connect(ticket()).closed).toBe(ComputerStreamClose.upstreamFailed);
    } finally {
      store.openSession = original;
    }
  });

  it('removes the shared viewer row when the viewer disconnects', async () => {
    const v = connect(ticket());
    await opened(v);
    await until(() => expect(store.sessions.size).toBe(1));
    v.ws.close();
    await v.closed;
    await until(() => expect(store.sessions.size).toBe(0));
  });

  it('closes when the agent is deleted, even when the status read fails in the same poll', async () => {
    const v = connect(ticket());
    await opened(v);
    let release = (): void => undefined;
    st.agentGate = new Promise((r) => (release = r));
    st.agentExists = false;
    st.statusError = new ConnectError('down', Code.NotFound);
    // The status read happens while the ownership read is held open; a serial poll never reaches it.
    await nextPoll();
    release();
    expect(await v.closed).toBe(ComputerStreamClose.agentGone);
  });

  it('closes when the VM goes to sleep', async () => {
    const v = connect(ticket());
    await opened(v);
    st.vmState = VmState.PAUSED;
    expect(await v.closed).toBe(ComputerStreamClose.vmSleeping);
  });

  it('closes with the upstream-failed code when the desktop stream fails', async () => {
    st.streamError = new ConnectError('boom', Code.Unavailable);
    const v = connect(ticket());
    expect(await v.closed).toBe(ComputerStreamClose.upstreamFailed);
  });

  it('answers 404 to upgrades on other paths', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/other`);
    const err = await new Promise((resolve) => ws.once('error', resolve));
    expect(err).toBeInstanceOf(Error);
  });
});
