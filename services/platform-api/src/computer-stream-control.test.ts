import { EventEmitter } from 'node:events';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer, PolicyGuard } from '@magnet/guard-proto';
import type { createLogger } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlFeed, ControlSignal } from './computer-control-feed.js';
import { CONTROL_RENEW_MS, Session } from './computer-stream-session.js';
import type { SessionCtx } from './computer-stream-session.js';
import { memoryViewStore } from './view-store-harness.js';
import type { MemoryViewStore } from './view-store-harness.js';

/**
 * The input holder's stream turns an explicit take over (the grant row) into control tokens for
 * the VM daemon, and nothing else does: the runtime saying the user holds the lock is not enough.
 */
const USER = ulid();
const AGENT = ulid();
const BEARER = 'user-bearer-secret';
const NEVER_MS = 3_600_000;
const RENEWALS = 3;

interface Fixture {
  session: Session;
  store: MemoryViewStore;
  /** Control tokens sent upstream on OpenStream, in order. */
  sent: string[];
  /** IssueControlToken requests. */
  minted: unknown[];
  warnings: Record<string, unknown>[];
  emit: (signal: ControlSignal) => void;
  ws: EventEmitter & { closed: boolean };
}

let mint: (n: number) => Promise<{ controlToken: string }>;
let fixture: Fixture | undefined;

function fakeWs(): EventEmitter & { closed: boolean } {
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    closed: false,
    send: () => undefined,
    close: () => {
      ws.closed = true;
      ws.readyState = WebSocket.CLOSED;
      ws.emit('close');
    },
  });
  return ws;
}

/**
 * A session, registered as the hub does, whose runtime reports a user hold and whose viewer
 * adopts input (no grant yet).
 */
async function start(withGuard = true): Promise<Fixture> {
  const store = memoryViewStore();
  const sent: string[] = [];
  const minted: unknown[] = [];
  const warnings: Record<string, unknown>[] = [];
  const subs = new Set<(s: ControlSignal) => void>();
  const computer = {
    getStatus: () =>
      Promise.resolve({
        vmId: 'vm1',
        kind: VmKind.SHARED,
        state: VmState.RUNNING,
        lock: ControlLock.USER,
      }),
    getControl: () => Promise.resolve({ lock: ControlLock.USER, lockVersion: 1 }),
    async *openStream(requests: AsyncIterable<{ controlToken?: string }>) {
      for await (const r of requests) if (r.controlToken) sent.push(r.controlToken);
      yield* [];
    },
  } as unknown as Client<typeof Computer>;
  const guard = {
    issueControlToken: (r: unknown) => {
      minted.push(r);
      return mint(minted.length);
    },
  } as unknown as Client<typeof PolicyGuard>;
  const feed: ControlFeed = {
    subscribe: (_u, _a, fn) => {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    close: () => Promise.resolve(),
  };
  const logger = {
    warn: (fields: Record<string, unknown>) => warnings.push(fields),
  } as unknown as ReturnType<typeof createLogger>;
  const ctx: SessionCtx = {
    computer,
    agents: { getAgent: () => Promise.resolve({}) } as unknown as Client<typeof Agents>,
    store,
    logger,
    now: () => Date.now(),
    pollMs: NEVER_MS,
    heartbeatMs: NEVER_MS,
    maxViewers: 3,
    feed,
    ...(withGuard ? { guard } : {}),
  };
  const ws = fakeWs();
  const claims = { u: USER, a: AGENT, vm: 'vm1', n: ulid(), exp: 0, s: ulid() };
  const adm = { claims, lock: ControlLock.USER, tokenExpiresAt: undefined, bearer: BEARER };
  await store.openSession(USER, AGENT, claims.s, ctx.maxViewers);
  const session = new Session(ws as unknown as WebSocket, ctx, adm, claims.s, () => undefined);
  session.start();
  const emit = (signal: ControlSignal): void => {
    for (const fn of [...subs]) fn(signal);
  };
  fixture = { session, store, sent, minted, warnings, emit, ws };
  return fixture;
}

describe('control tokens on the holder stream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mint = (n) => Promise.resolve({ controlToken: `ct-${String(n)}` });
  });

  afterEach(() => {
    fixture?.session.close(1000, 'done');
    fixture = undefined;
    vi.useRealTimers();
  });

  it('mints nothing on runtime lock state alone, then a token per renewal once the user took over', async () => {
    const f = await start();
    await vi.advanceTimersByTimeAsync(CONTROL_RENEW_MS * RENEWALS);
    // The runtime says USER and the viewer adopted input, but nobody clicked take over.
    expect(f.store.holders.size).toBe(1);
    expect(f.minted).toEqual([]);
    expect(f.sent).toEqual([]);

    // The take over: the control route opens the grant, then announces the holder.
    await f.store.openGrant(USER, AGENT);
    f.emit({ to: 'user' });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.minted).toEqual([{ userOidcToken: BEARER, agentId: AGENT }]);
    expect(f.sent).toEqual(['ct-1']);
    await vi.advanceTimersByTimeAsync(CONTROL_RENEW_MS * RENEWALS);
    expect(f.sent).toEqual(['ct-1', 'ct-2', 'ct-3', 'ct-4']);
  });

  it('stops renewing once the grant ends, as after a hand back on another replica', async () => {
    const f = await start();
    await f.store.openGrant(USER, AGENT);
    f.emit({ to: 'user' });
    await vi.advanceTimersByTimeAsync(CONTROL_RENEW_MS);
    expect(f.sent).toEqual(['ct-1', 'ct-2']);
    const renew = vi.spyOn(f.store, 'renewGrant');

    await f.store.endGrant(USER, AGENT);
    await vi.advanceTimersByTimeAsync(CONTROL_RENEW_MS);
    expect(renew).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CONTROL_RENEW_MS * RENEWALS);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(f.sent).toEqual(['ct-1', 'ct-2']);
    expect(f.minted).toHaveLength(2);
  });

  it('warns once per session when the holder may type but no guard is configured', async () => {
    const f = await start(false);
    await f.store.openGrant(USER, AGENT);
    f.emit({ to: 'user' });
    await vi.advanceTimersByTimeAsync(0);
    f.emit({ to: 'user' });
    await vi.advanceTimersByTimeAsync(CONTROL_RENEW_MS * RENEWALS);
    expect(f.warnings).toEqual([{ event: 'computer_stream.control_token_unconfigured' }]);
    expect(f.sent).toEqual([]);
  });

  it('logs a failed mint without the bearer, keeps the stream open and retries next renewal', async () => {
    const f = await start();
    mint = (n) =>
      n === 1
        ? Promise.reject(new ConnectError(`bad ${BEARER}`, Code.Unauthenticated))
        : Promise.resolve({ controlToken: `ct-${String(n)}` });
    await f.store.openGrant(USER, AGENT);
    f.emit({ to: 'user' });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent).toEqual([]);
    expect(f.warnings).toEqual([
      { event: 'computer_stream.control_token_failed', code: 'Unauthenticated' },
    ]);
    expect(JSON.stringify(f.warnings)).not.toContain(BEARER);
    expect(f.ws.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(CONTROL_RENEW_MS);
    expect(f.sent).toEqual(['ct-2']);
  });
});
