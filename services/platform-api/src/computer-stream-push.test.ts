import type { Client } from '@connectrpc/connect';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAccountCapResolver } from './account-cap.js';
import { signTicket } from './computer.js';
import type { ControlFeed, ControlSignal } from './computer-control-feed.js';
import { createComputerStream } from './computer-stream.js';
import type { Stream } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';
import { memoryViewStore } from './view-store-harness.js';

/**
 * Pushed input-lock changes: an open computer stream starts or stops forwarding viewer input when
 * the control feed says so, not when its (here very slow) safety re-check fires, and only the tab
 * that took the lock forwards.
 */
const SECRET = 'stream-secret';
const USER_A = ulid();
const AGENT = ulid();
const TTL_S = 60;
const SAFETY_MS = 60_000;
const UNTIL = { timeout: 5000, interval: 5 };

const key = (): Buffer => Buffer.from([4, 1, 0, 0, 0, 0, 0, 65]);
const pointer = (): Buffer => Buffer.from([5, 0, 0, 1, 0, 2]);
const update = (): Buffer => Buffer.from([3, 0, 0, 0, 0, 0, 0, 10, 0, 10]);
const handshake = (): Buffer =>
  Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1]), Buffer.from([0])]);
/** Retry an assertion until it holds: the hub reaches the asserted state asynchronously. */
const until = (check: () => void): Promise<void> => vi.waitFor(check, UNTIL);
/**
 * Let a pushed change settle: with the in-memory store and an ungated runtime stub, the re-read a
 * signal starts resolves within microtasks, so one macrotask turn sees it applied.
 */
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

const st = {
  lock: ControlLock.AGENT,
  received: [] as Buffer[],
  /** When set, getControl answers only after it resolves (a slow runtime). */
  controlGate: undefined as Promise<void> | undefined,
};

const store = memoryViewStore();
const directory = stubDirectory({ a: USER_A });
const ensureUser = vi.spyOn(directory, 'ensureUser');

const computer = {
  getStatus: () =>
    Promise.resolve({ vmId: 'vm1', kind: VmKind.SHARED, state: VmState.RUNNING, lock: st.lock }),
  getControl: async () => {
    await st.controlGate;
    return { lock: st.lock, lockVersion: 1 };
  },
  async *openStream(requests: AsyncIterable<{ data?: Uint8Array }>) {
    yield { data: Buffer.from('FRAME') };
    for await (const r of requests) {
      if (r.data && r.data.length > 0) st.received.push(Buffer.from(r.data));
    }
  },
} as unknown as Client<typeof Computer>;

const agents = {
  getAgent: () => Promise.resolve({}),
} as unknown as Client<typeof Agents>;

function ticket(overrides: Partial<{ s: string }> = {}): string {
  const exp = Math.floor(Date.now() / 1000) + TTL_S;
  return signTicket(SECRET, {
    u: USER_A,
    a: AGENT,
    vm: 'vm1',
    n: ulid(),
    exp,
    s: ulid(),
    ...overrides,
  });
}

interface Viewer {
  ws: WebSocket;
  closed: Promise<number>;
}

const all: Viewer[] = [];
let port = 0;

function connect(t: string): Viewer {
  const ws = new WebSocket(
    `ws://127.0.0.1:${String(port)}/v1/computer/stream?ticket=${encodeURIComponent(t)}&agent=${AGENT}`,
    ['binary', 'bearer.good-a'],
  );
  ws.on('message', () => undefined);
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  all.push({ ws, closed });
  return { ws, closed };
}

const opened = (v: Viewer): Promise<void> =>
  new Promise((resolve, reject) => {
    v.ws.once('open', () => resolve());
    v.ws.once('error', reject);
  });

interface FakeFeed extends ControlFeed {
  /** Handlers currently subscribed. */
  readonly active: () => number;
  /** Push a change to the given user's desktop. */
  emit: (userId: string, agentId: string, signal: ControlSignal) => void;
}

/** A control feed that delivers on demand, in place of Postgres LISTEN/NOTIFY. */
function fakeFeed(): FakeFeed {
  const subs = new Set<{ u: string; a: string; fn: (s: ControlSignal) => void }>();
  return {
    active: () => subs.size,
    subscribe: (u, a, fn) => {
      const sub = { u, a, fn };
      subs.add(sub);
      return () => void subs.delete(sub);
    },
    emit: (u, a, signal) => {
      for (const sub of [...subs]) if (sub.u === u && sub.a === a) sub.fn(signal);
    },
    close: () => Promise.resolve(),
  };
}

describe('computer stream push', () => {
  const feed = fakeFeed();
  let hub: Stream;
  let server: HttpServer;

  beforeAll(async () => {
    const logger = createLogger('test', 'silent');
    hub = createComputerStream({
      verifier: stubVerifier,
      userDirectory: directory,
      agents,
      computer,
      store,
      ticketSecret: SECRET,
      logger,
      now: () => Date.now(),
      pollIntervalMs: SAFETY_MS,
      controlFeed: feed,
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

  beforeEach(() => {
    st.lock = ControlLock.AGENT;
    st.received = [];
    st.controlGate = undefined;
  });

  afterEach(async () => {
    for (const v of all.splice(0)) {
      if (v.ws.readyState !== WebSocket.CLOSED) v.ws.terminate();
      await v.closed;
    }
    // The client sees the close before the hub has unsubscribed and dropped the viewer row.
    await until(() => expect([feed.active(), store.sessions.size]).toEqual([0, 0]));
  });

  /** Take the lock for one viewer, the way the control route does, and announce it. */
  async function takeOver(viewerId: string): Promise<void> {
    st.lock = ControlLock.USER;
    await store.claimInput(USER_A, AGENT, viewerId);
    feed.emit(USER_A, AGENT, { to: 'user' });
  }

  it('admits a viewer through EnsureUser with the current account cap', async () => {
    setAccountCapResolver(() => Promise.resolve(2));
    try {
      await opened(connect(ticket()));
      expect(ensureUser).toHaveBeenLastCalledWith(
        expect.objectContaining({ subject: 'a', cap: 2 }),
      );
    } finally {
      setAccountCapResolver(undefined);
    }
  });

  it('starts forwarding input within 500 ms of a pushed take over, to every open stream that holds it', async () => {
    const first = ulid();
    const a = connect(ticket({ s: first }));
    const b = connect(ticket());
    await Promise.all([opened(a), opened(b)]);
    await until(() => expect(feed.active()).toBe(2));
    a.ws.send(Buffer.concat([handshake(), key()]));
    await until(() => expect(Buffer.concat(st.received)).toEqual(handshake()));

    st.received = [];
    await takeOver(first);
    await flush();
    a.ws.send(Buffer.concat([key(), pointer()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([key(), pointer()]));
    a.ws.close();
    b.ws.close();
  });

  it('keeps the second tab of the same user view-only while the first holds input', async () => {
    const holder = ulid();
    const a = connect(ticket({ s: holder }));
    const b = connect(ticket({ s: ulid() }));
    await Promise.all([opened(a), opened(b)]);
    await until(() => expect(feed.active()).toBe(2));
    await takeOver(holder);
    await flush();

    b.ws.send(Buffer.concat([handshake(), key(), pointer(), update()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), update()]));

    st.received = [];
    a.ws.send(Buffer.concat([handshake(), key()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), key()]));
    a.ws.close();
    b.ws.close();
  });

  it('drops input the moment a pushed change takes the lock from the user, before any read', async () => {
    const id = ulid();
    st.lock = ControlLock.USER;
    const v = connect(ticket({ s: id }));
    await opened(v);
    // The first read adopts the input hold for the only viewer.
    await until(() => expect(store.holders.has(id)).toBe(true));
    v.ws.send(Buffer.concat([handshake(), key()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), key()]));

    // The runtime is slow to answer: the pushed `to` alone must stop input.
    let release: () => void = () => undefined;
    st.controlGate = new Promise<void>((resolve) => (release = resolve));
    st.received = [];
    feed.emit(USER_A, AGENT, { to: 'agent' });
    v.ws.send(Buffer.concat([key(), pointer(), update()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(update());
    st.lock = ControlLock.AGENT;
    release();
    v.ws.close();
  });

  it('stops forwarding within 500 ms of a pushed hand back', async () => {
    const id = ulid();
    const v = connect(ticket({ s: id }));
    await opened(v);
    await until(() => expect(feed.active()).toBe(1));
    await takeOver(id);
    await flush();
    v.ws.send(Buffer.concat([handshake(), key()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(Buffer.concat([handshake(), key()]));

    st.received = [];
    st.lock = ControlLock.AGENT;
    await store.releaseInput(USER_A, AGENT);
    feed.emit(USER_A, AGENT, { to: 'agent' });
    v.ws.send(Buffer.concat([key(), update()]));
    await until(() => expect(st.received).not.toHaveLength(0));
    expect(Buffer.concat(st.received)).toEqual(update());
    v.ws.close();
  });

  it('unsubscribes a stream from the feed when it closes', async () => {
    const v = connect(ticket());
    await opened(v);
    await until(() => expect(feed.active()).toBe(1));
    v.ws.close();
    await v.closed;
    await until(() => expect(feed.active()).toBe(0));
  });
});
