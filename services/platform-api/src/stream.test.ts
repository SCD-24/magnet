import type pg from 'pg';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { Code, ConnectError } from '@connectrpc/connect';
import { AuthError } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setAccountCapResolver } from './account-cap.js';
import { fetchEvent, listEventsAfter } from './events.js';
import { CLOSE_SLOW_CONSUMER, STREAM_MAX_BUFFERED_BYTES } from './stream.js';
import { closeInfo, closeCode, fakeListener, useStreamServer } from './stream-harness.js';
import type { StreamOverrides } from './stream-harness.js';
import { fetchWaitingTasks } from './sub-agents.js';

vi.mock('./events.js', () => ({ fetchEvent: vi.fn(), listEventsAfter: vi.fn() }));
vi.mock('./sub-agents.js', () => ({ fetchWaitingTasks: vi.fn(() => Promise.resolve([])) }));

const USER_A = ulid();
const USER_B = ulid();
const UNAUTHORIZED = 4401;
const INTERNAL = 1011;
const RECONNECT_BASE_MS = 500;
const OVERSIZED_ID_LENGTH = 10_000;
const listeners: ReturnType<typeof fakeListener>[] = [];
const { url, override, login } = useStreamServer({ a: USER_A, b: USER_B }, () => {
  listeners.push(fakeListener());
  return listeners[listeners.length - 1] as unknown as pg.Client;
});

const queries = (l: (typeof listeners)[number] | undefined) =>
  l?.query.mock.calls.map((c) => (c as unknown[])[0]);
/** The first listener's startup statements, read before clearMocks empties call history per test. */
let startupQueries: unknown[] | undefined;
beforeAll(() => {
  startupQueries = queries(listeners[0]);
});

function fakeLogger(): Logger {
  return { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

function rejecting(err: Error): NonNullable<StreamOverrides['verifier']> {
  return { verify: () => Promise.reject(err) };
}

async function authClose(frame = JSON.stringify({ type: 'auth', token: 'good-a' })) {
  const ws = new WebSocket(url());
  await new Promise((resolve) => ws.once('open', resolve));
  const closed = closeInfo(ws);
  ws.send(frame);
  return closed;
}

describe('stream auth', () => {
  it('closes 4401 when no auth frame arrives in time', async () => {
    const ws = new WebSocket(url());
    expect(await closeCode(ws)).toBe(UNAUTHORIZED);
  });

  it('closes 4401 on a bad token', async () => {
    const ws = new WebSocket(url());
    await new Promise((resolve) => ws.once('open', resolve));
    const closed = closeCode(ws);
    ws.send(JSON.stringify({ type: 'auth', token: 'evil' }));
    expect(await closed).toBe(UNAUTHORIZED);
  });

  it('closes 4401 and logs bad_frame on an unparseable auth frame', async () => {
    const logger = fakeLogger();
    override({ logger });
    expect(await authClose('not json')).toEqual({ code: UNAUTHORIZED, reason: 'unauthorized' });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'stream.auth_rejected', reason: 'bad_frame' }),
      expect.any(String),
    );
  });

  it('closes 4401 with the reason for an expired token and logs the skew', async () => {
    const logger = fakeLogger();
    const exp = Math.floor(Date.now() / 1000) - 120;
    override({
      logger,
      verifier: rejecting(Object.assign(new AuthError('expired', 'x'), { exp })),
    });
    expect(await authClose()).toEqual({ code: UNAUTHORIZED, reason: 'expired' });
    const [fields] = vi.mocked(logger.warn).mock.calls[0] as [{ expSkewSec: number }];
    expect(fields).toMatchObject({ event: 'stream.auth_rejected', reason: 'expired' });
    expect(fields.expSkewSec).toBeGreaterThanOrEqual(120);
  });

  it('closes 1011 and logs stage verify when the verifier throws a plain error', async () => {
    const logger = fakeLogger();
    override({ logger, verifier: rejecting(new Error('boom')) });
    expect(await authClose()).toEqual({ code: INTERNAL, reason: 'internal error' });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'stream.auth_failed', stage: 'verify', err: 'boom' }),
      expect.any(String),
    );
  });

  it('closes 1011 when JWKS discovery fails', async () => {
    override({ verifier: rejecting(new AuthError('discovery', 'jwks down')) });
    expect((await authClose()).code).toBe(INTERNAL);
  });

  it('closes 1011 and logs stage ensureUser with the connect code', async () => {
    const logger = fakeLogger();
    const err = new ConnectError('guard down', Code.Unavailable);
    override({
      logger,
      userDirectory: {
        ensureUser: () => Promise.reject(err),
      } as unknown as StreamOverrides['userDirectory'],
    });
    expect((await authClose()).code).toBe(INTERNAL);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'stream.auth_failed',
        stage: 'ensureUser',
        code: Code.Unavailable,
      }),
      expect.any(String),
    );
  });

  it('sends the current account cap with EnsureUser', async () => {
    setAccountCapResolver(() => Promise.resolve(6));
    const ensureUser = vi.fn<(req: unknown) => Promise<unknown>>(() =>
      Promise.resolve({ userId: USER_A, status: 'x' }),
    );
    override({ userDirectory: { ensureUser } as unknown as StreamOverrides['userDirectory'] });
    try {
      expect((await authClose()).reason).toBe('account_pending');
      expect(ensureUser).toHaveBeenCalledWith(expect.objectContaining({ subject: 'a', cap: 6 }));
    } finally {
      setAccountCapResolver(undefined);
    }
  });

  it.each([
    ['pending', 'account_pending'],
    ['rejected', 'account_rejected'],
    ['bogus', 'account_pending'],
  ])('refuses a %s account with an error frame', async (status, code) => {
    override({
      userDirectory: {
        ensureUser: () => Promise.resolve({ userId: USER_A, status }),
      } as unknown as StreamOverrides['userDirectory'],
    });
    const ws = new WebSocket(url());
    await new Promise((resolve) => ws.once('open', resolve));
    const frames: unknown[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d))));
    const closed = closeInfo(ws);
    ws.send(JSON.stringify({ type: 'auth', token: 'good-a' }));
    expect((await closed).reason).toBe(code);
    expect(frames).toEqual([{ type: 'error', code }]);
  });

  it('destroys upgrades on other paths', async () => {
    const ws = new WebSocket(url().replace('/v1/stream', '/other'));
    const err = await new Promise((resolve) => ws.once('error', resolve));
    expect(err).toBeInstanceOf(Error);
  });
});

type Frame = { type: string; taskId?: string; replayed?: number };

describe('stream alive forwarding', () => {
  const sockets: WebSocket[] = [];
  const alivePayload = (userId: string, taskId: string) =>
    JSON.stringify({ user_id: userId, task_id: taskId });
  const notify = (channel: string, payload: string, l = listeners[0]) =>
    l?.emit('notification', { channel, payload });

  async function connect(user: 'a' | 'b'): Promise<Frame[]> {
    const ws = await login(user);
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d))));
    return frames;
  }

  /** An event_log round trip: frames sent earlier on the same socket have arrived once it shows. */
  async function barrier(...all: [string, Frame[]][]): Promise<void> {
    for (const [user, frames] of all) {
      const id = ulid();
      vi.mocked(fetchEvent).mockResolvedValueOnce({ id } as never);
      notify('event_log', JSON.stringify({ id, user_id: user }));
      await vi.waitFor(() => expect(frames.some((f) => f.type === 'event')).toBe(true));
    }
  }

  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.close();
    vi.mocked(fetchEvent).mockReset();
    vi.mocked(listEventsAfter).mockReset();
  });

  it('sends one alive frame to each socket of the named user only', async () => {
    const a1 = await connect('a');
    const a2 = await connect('a');
    const b = await connect('b');
    const taskId = ulid();
    notify('task_alive', alivePayload(USER_A, taskId));
    await barrier([USER_A, a1], [USER_A, a2], [USER_B, b]);
    const alive = { type: 'alive', taskId };
    expect([a1, a2].map((f) => f.filter((x) => x.type === 'alive'))).toEqual([[alive], [alive]]);
    expect(b.filter((f) => f.type === 'alive')).toEqual([]);
    expect(fetchEvent).toHaveBeenCalledTimes(3);
  });

  it("repeats a sub-agent's alive notice for the task waiting on it, to its user only", async () => {
    const a = await connect('a');
    const b = await connect('b');
    const [child, root] = [ulid(), ulid()];
    vi.mocked(fetchWaitingTasks).mockResolvedValueOnce([{ taskId: root, kind: 'sub_agent' }]);
    notify('task_alive', alivePayload(USER_A, child));
    await vi.waitFor(() => expect(a.filter((f) => f.type === 'alive')).toHaveLength(2));
    await barrier([USER_A, a], [USER_B, b]);
    expect(a.filter((f) => f.type === 'alive')).toEqual([
      { type: 'alive', taskId: child },
      { type: 'alive', taskId: root, subAgents: true },
    ]);
    expect(b.filter((f) => f.type === 'alive')).toEqual([]);
    expect(fetchWaitingTasks).toHaveBeenCalledWith(expect.anything(), USER_A, child);
  });

  it.each([
    ['not json', 'not json'],
    ['missing task_id', JSON.stringify({ user_id: USER_A })],
    ['wrong types', JSON.stringify({ user_id: 1, task_id: [] })],
    ['non-ULID ids', alivePayload('abc', 'def')],
    ['oversized ids', alivePayload('0'.repeat(OVERSIZED_ID_LENGTH), ulid())],
  ])('ignores a malformed payload (%s) without logging', async (_name, payload) => {
    const logger = fakeLogger();
    override({ logger });
    const a = await connect('a');
    notify('task_alive', payload);
    notify('other_channel', alivePayload(USER_A, ulid()));
    await barrier([USER_A, a]);
    expect(a.map((f) => f.type)).toEqual(['event']);
    for (const level of ['warn', 'error', 'info', 'debug'] as const) {
      expect(logger[level]).not.toHaveBeenCalled();
    }
  });

  it('still forwards event_log notices as event frames to their owner', async () => {
    const a = await connect('a');
    const b = await connect('b');
    const event = { id: ulid(), type: 'message.received' };
    vi.mocked(fetchEvent).mockResolvedValueOnce(event as never);
    notify('event_log', JSON.stringify({ id: event.id, user_id: USER_A }));
    await vi.waitFor(() => expect(a.map((f) => f.type)).toEqual(['event']));
    expect(fetchEvent).toHaveBeenCalledWith(expect.anything(), USER_A, event.id);
    expect(b).toEqual([]);
  });

  const takeoverRow = (type: string, payload: object) => ({
    id: ulid(),
    agent_id: ulid(),
    task_id: null,
    type,
    payload,
    occurred_at: new Date('2025-01-02T03:04:05.678Z'),
    source: 'runtime',
    trust: 'system',
  });

  it.each([
    [
      'computer.control_changed',
      takeoverRow('computer.control_changed', {
        agent_id: ulid(),
        from: 'agent',
        to: 'user',
        holder: 'user',
        version: 3,
        expires_at: '2025-01-02T03:09:05.678Z',
        reason: 'user_takeover',
      }),
    ],
    [
      'tool.outcome blocked',
      takeoverRow('tool.outcome', { status: 'blocked', errorClass: 'not_run:control_held' }),
    ],
    [
      'tool.outcome error',
      takeoverRow('tool.outcome', { status: 'error', errorClass: 'not_run:control_held' }),
    ],
  ])('delivers a %s event unchanged to its owner only', async (_name, row) => {
    const a = await connect('a');
    const b = await connect('b');
    vi.mocked(fetchEvent).mockResolvedValueOnce(row as never);
    notify('event_log', JSON.stringify({ id: row.id, user_id: USER_A }));
    await vi.waitFor(() => expect(a.map((f) => f.type)).toEqual(['event']));
    await barrier([USER_A, a], [USER_B, b]);
    const forRow = (f: Frame) => (f as { event?: { id: string } }).event?.id === row.id;
    expect(a.filter(forRow)).toEqual([
      { type: 'event', event: { ...row, occurred_at: row.occurred_at.toISOString() } },
    ]);
    expect(fetchEvent).toHaveBeenCalledWith(expect.anything(), USER_A, row.id);
    expect(b.filter(forRow)).toEqual([]);
  });

  it('closes 4408 a slow consumer of the named user on an alive notice', async () => {
    const a = await login('a');
    sockets.push(a);
    const over = vi
      .spyOn(WebSocket.prototype, 'bufferedAmount', 'get')
      .mockReturnValue(STREAM_MAX_BUFFERED_BYTES + 1);
    try {
      const closed = closeCode(a);
      notify('task_alive', alivePayload(USER_A, ulid()));
      expect(await closed).toBe(CLOSE_SLOW_CONSUMER);
    } finally {
      over.mockRestore();
    }
  });

  it('leaves replay unchanged for a socket still catching up', async () => {
    const item = { id: ulid(), type: 'message.received' };
    let release: (v: { items: never[]; truncated: boolean }) => void = () => undefined;
    vi.mocked(listEventsAfter).mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const ws = new WebSocket(url());
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d))));
    await new Promise((resolve) => ws.once('open', resolve));
    ws.send(JSON.stringify({ type: 'auth', token: 'good-a', after: ulid() }));
    await vi.waitFor(() => expect(listEventsAfter).toHaveBeenCalled());
    notify('task_alive', alivePayload(USER_A, ulid()));
    release({ items: [item] as never[], truncated: false });
    await vi.waitFor(() => expect(frames.some((f) => f.type === 'ready')).toBe(true));
    expect(frames.filter((f) => f.type !== 'alive')).toEqual([
      { type: 'event', event: item },
      { type: 'ready', replayed: 1 },
    ]);
  });

  it('listens on task_alive before event_log so the last statement still signals readiness', async () => {
    expect(startupQueries).toEqual(['LISTEN task_alive', 'LISTEN event_log']);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    listeners[0]?.emit('end');
    vi.advanceTimersByTime(RECONNECT_BASE_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(listeners).toHaveLength(2));
    await vi.waitFor(() =>
      expect(queries(listeners[1])).toEqual(['LISTEN task_alive', 'LISTEN event_log']),
    );
  });
});
