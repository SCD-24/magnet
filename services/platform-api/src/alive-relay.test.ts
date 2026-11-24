import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALIVE_RELAY_CACHE_MAX, AliveRelay } from './alive-relay.js';
import { fetchWaitingTasks } from './sub-agents.js';
import type { WaitingTask } from './sub-agents.js';

vi.mock('./sub-agents.js', () => ({ fetchWaitingTasks: vi.fn() }));

const USER_A = '01XXXXXXXXXXXXXXXXXXXXXX07';
const USER_B = '01XXXXXXXXXXXXXXXXXXXXXX08';
const CHILD = '01HZX3Q8V0K6M2N4P5R7S9T1WC';
const PARENT = '01HZX3Q8V0K6M2N4P5R7S9T1WD';
const ROOT = '01HZX3Q8V0K6M2N4P5R7S9T1WE';
const GRAND = '01HZX3Q8V0K6M2N4P5R7S9T1WF';
const pool = {} as pg.Pool;
const lookup = vi.mocked(fetchWaitingTasks);
const subAgent = (taskId: string): WaitingTask => ({ taskId, kind: 'sub_agent' });
const delegation = (taskId: string): WaitingTask => ({ taskId, kind: 'delegation' });

function setup() {
  const send = vi.fn();
  const logger = { warn: vi.fn() };
  const relay = new AliveRelay<string>(send);
  const forward = (userId: string, taskId: string, sockets: string[] | undefined = ['ws']) =>
    relay.forward({ pool, logger }, { userId, taskId }, sockets);
  const sentTasks = () => send.mock.calls.map(([, frame]) => (frame as { taskId: string }).taskId);
  return { send, logger, relay, forward, sentTasks };
}

describe('AliveRelay', () => {
  beforeEach(() => lookup.mockReset());

  it("repeats a sub-agent's alive frame for the root and parent tasks waiting on it", async () => {
    lookup.mockResolvedValue([subAgent(ROOT), subAgent(PARENT)]);
    const { send, forward } = setup();
    await forward(USER_A, CHILD, ['ws1', 'ws2']);
    const frame = (taskId: string) => ({ type: 'alive', taskId });
    // Only the repeated frames say the task has sub-agents: the child's own frame does not.
    const waiting = (taskId: string) => ({ ...frame(taskId), subAgents: true });
    expect(send.mock.calls).toEqual([
      ['ws1', frame(CHILD)],
      ['ws2', frame(CHILD)],
      ['ws1', waiting(ROOT)],
      ['ws2', waiting(ROOT)],
      ['ws1', waiting(PARENT)],
      ['ws2', waiting(PARENT)],
    ]);
    expect(lookup).toHaveBeenCalledWith(pool, USER_A, CHILD);
  });

  it('marks only the sub-agent paths subAgents, not a delegation ancestor', async () => {
    lookup.mockResolvedValue([subAgent(ROOT), subAgent(PARENT), delegation(GRAND)]);
    const { send, forward } = setup();
    await forward(USER_A, CHILD);
    expect(send.mock.calls.map(([, frame]) => frame)).toEqual([
      { type: 'alive', taskId: CHILD },
      { type: 'alive', taskId: ROOT, subAgents: true },
      { type: 'alive', taskId: PARENT, subAgents: true },
      { type: 'alive', taskId: GRAND },
    ]);
  });

  it('sends only the own frame of a task nobody waits on', async () => {
    lookup.mockResolvedValue([]);
    const { forward, sentTasks } = setup();
    await forward(USER_A, CHILD);
    expect(sentTasks()).toEqual([CHILD]);
  });

  it('looks a task up once however often it pings, also when nobody waits on it', async () => {
    lookup.mockResolvedValueOnce([subAgent(ROOT)]).mockResolvedValueOnce([]);
    const { forward, sentTasks } = setup();
    for (const taskId of [CHILD, CHILD, CHILD, ROOT, ROOT]) await forward(USER_A, taskId);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(sentTasks()).toEqual([CHILD, ROOT, CHILD, ROOT, CHILD, ROOT, ROOT, ROOT]);
  });

  it("never serves one user's remembered answer to another user", async () => {
    lookup.mockResolvedValueOnce([subAgent(ROOT)]).mockResolvedValueOnce([]);
    const { forward, sentTasks } = setup();
    await forward(USER_A, CHILD);
    await forward(USER_B, CHILD);
    expect(lookup.mock.calls.map(([, userId]) => userId)).toEqual([USER_A, USER_B]);
    expect(sentTasks()).toEqual([CHILD, ROOT, CHILD]);
  });

  it('does no lookup for a user without sockets', async () => {
    const { send, logger, relay } = setup();
    await relay.forward({ pool, logger }, { userId: USER_A, taskId: CHILD }, undefined);
    expect(lookup).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('still sends the own frame when the lookup fails, logs it and asks again next time', async () => {
    lookup.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce([subAgent(ROOT)]);
    const { logger, forward, sentTasks } = setup();
    await expect(forward(USER_A, CHILD)).resolves.toBeUndefined();
    expect(sentTasks()).toEqual([CHILD]);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'stream.alive_waiting_failed', err: 'db down' },
      expect.any(String),
    );
    await forward(USER_A, CHILD);
    expect(sentTasks()).toEqual([CHILD, CHILD, ROOT]);
  });

  it('forgets the oldest lookup once the cache is full', async () => {
    lookup.mockResolvedValue([]);
    const { forward } = setup();
    await forward(USER_A, CHILD);
    for (let i = 0; i < ALIVE_RELAY_CACHE_MAX; i += 1) await forward(USER_A, `T${String(i)}`);
    await forward(USER_A, `T${String(ALIVE_RELAY_CACHE_MAX - 1)}`);
    expect(lookup).toHaveBeenCalledTimes(ALIVE_RELAY_CACHE_MAX + 1);
    await forward(USER_A, CHILD);
    expect(lookup).toHaveBeenCalledTimes(ALIVE_RELAY_CACHE_MAX + 2);
  });
});

describe('AliveRelay queued notice', () => {
  it("forwards the queued flag on the task's own frame only", async () => {
    lookup.mockResolvedValue([subAgent(ROOT)]);
    const { send, relay } = setup();
    await relay.forward(
      { pool, logger: { warn: vi.fn() } },
      { userId: USER_A, taskId: CHILD, queued: true },
      ['ws'],
    );
    expect(send.mock.calls.map(([, frame]) => frame)).toEqual([
      { type: 'alive', taskId: CHILD, queued: true },
      { type: 'alive', taskId: ROOT, subAgents: true },
    ]);
  });
});

describe('AliveRelay status', () => {
  it('carries the status on the own frame and delegation ancestors, not sub-agent parents', async () => {
    lookup.mockResolvedValue([subAgent(ROOT), delegation(GRAND)]);
    const { send, relay } = setup();
    const status = { kind: 'retrying' as const, attempt: 2, maxAttempts: 6 };
    await relay.forward(
      { pool, logger: { warn: vi.fn() } },
      { userId: USER_A, taskId: CHILD, status },
      ['ws'],
    );
    expect(send.mock.calls.map(([, frame]) => frame)).toEqual([
      { type: 'alive', taskId: CHILD, status },
      { type: 'alive', taskId: ROOT, subAgents: true },
      { type: 'alive', taskId: GRAND, status },
    ]);
  });
});
