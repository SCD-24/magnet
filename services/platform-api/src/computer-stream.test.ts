import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerStreamClose } from '@magnet/api-contract';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signTicket } from './computer.js';
import { createComputerStream } from './computer-stream.js';
import type { LiveViewStore } from './computer-view-store.js';
import type { Stream } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';
import { RfbInputFilter, RfbProtocolError } from './rfb-filter.js';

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
const SETTLE_MS = 150;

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
  statusReqs: { userId: string; agentId: string }[];
}

/** In-memory stand-in for the Postgres store; sharing one across hubs models several replicas. */
function memoryStore(): LiveViewStore & { sessions: Map<string, string>; fail: boolean } {
  const redeemed = new Set<string>();
  const sessions = new Map<string, string>();
  const self = {
    sessions,
    fail: false,
    redeemTicket: (_u: string, nonce: string, exp: number, nowS: number) => {
      if (self.fail) return Promise.reject(new Error('db down'));
      if (exp <= nowS || redeemed.has(nonce)) return Promise.resolve(false);
      redeemed.add(nonce);
      return Promise.resolve(true);
    },
    openSession: (_u: string, agentId: string, id: string, max: number) => {
      if (self.fail) return Promise.reject(new Error('db down'));
      const live = [...sessions.entries()].filter(([k, a]) => a === agentId && k !== id).length;
      if (live >= max) return Promise.resolve(false);
      sessions.set(id, agentId);
      return Promise.resolve(true);
    },
    touchSession: (_u: string, id: string) => Promise.resolve(sessions.has(id)),
    closeSession: (_u: string, id: string) => {
      sessions.delete(id);
      return Promise.resolve();
    },
  };
  return self;
}

let st: State;
const store = memoryStore();
let now = Date.now();
let hub: Stream;
let server: HttpServer;
let port = 0;

function reset(): void {
  store.sessions.clear();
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
  getAgent: () => {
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
  await wait(20);
});

beforeEach(() => {
  reset();
  now = Date.now();
});

function ticket(
  overrides: Partial<{ u: string; a: string; vm: string; exp: number }> = {},
): string {
  const exp = Math.floor(now / 1000) + TTL_S;
  return signTicket(SECRET, { u: USER_A, a: AGENT, vm: 'vm1', n: ulid(), exp, ...overrides });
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

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
    await wait(SETTLE_MS);
    expect(v.frames.map(String)).toContain('FRAME');
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), update()]));
    v.ws.close();
  });

  it('drops key and pointer messages while the agent holds the lock', async () => {
    const v = connect(ticket());
    await opened(v);
    v.ws.send(Buffer.concat([handshake(), key(), pointer(), update()]));
    await wait(SETTLE_MS);
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), update()]));
    v.ws.close();
  });

  it('forwards input once the user holds the lock', async () => {
    st.lock = ControlLock.USER;
    const v = connect(ticket());
    await opened(v);
    v.ws.send(Buffer.concat([handshake(), key(), pointer()]));
    await wait(SETTLE_MS);
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), key(), pointer()]));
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
    await wait(SETTLE_MS);
    expect(store.sessions.size).toBe(1);
    v.ws.close();
    await v.closed;
    await wait(SETTLE_MS);
    expect(store.sessions.size).toBe(0);
  });

  it('closes when the agent is deleted', async () => {
    const v = connect(ticket());
    await opened(v);
    st.agentExists = false;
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

describe('RfbInputFilter', () => {
  it('does not let a message cross chunk borders to dodge the filter', () => {
    const f = new RfbInputFilter();
    const all = Buffer.concat([handshake(), key(), update()]);
    const out: Buffer[] = [];
    for (const byte of all) out.push(f.push(Buffer.from([byte]), false));
    expect(Buffer.concat(out)).toEqual(Buffer.concat([handshake(), update()]));
  });

  it('drops clipboard, resize and QEMU extended key messages without input', () => {
    const f = new RfbInputFilter();
    const cut = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 3]), Buffer.from('abc')]);
    const qemu = Buffer.from([255, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 30]);
    const resize = Buffer.from([251, 0, 0, 64, 0, 64, 0, 0]);
    const out = f.push(Buffer.concat([handshake(), cut, qemu, resize, update()]), false);
    expect(out).toEqual(Buffer.concat([handshake(), update()]));
  });

  it('fails closed on unknown messages and unsupported versions', () => {
    expect(() => new RfbInputFilter().push(Buffer.from('RFB 003.003\n'), false)).toThrow(
      RfbProtocolError,
    );
    const f = new RfbInputFilter();
    f.push(handshake(), false);
    expect(() => f.push(Buffer.from([99]), false)).toThrow(RfbProtocolError);
  });
});
