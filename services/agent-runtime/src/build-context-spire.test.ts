import { fakePool } from '@magnet/db/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import type { RuntimeActivityDeps } from './activities.js';
import type { SpireEntries } from './spire-entries.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const REQ = { userId: USER, agentId: AGENT, threadId: THREAD };
/** The round-3 guidance read (effectiveGuidance in @magnet/db). */
const GUIDANCE_SQL = 'FROM runtime.user_system_guidance';
const REGISTER_FAILED = 'spire.entry.register_failed';
/** Macrotasks to let every read that could still run finish. */
const FLUSH_TURNS = 5;

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const flush = async () => {
  for (let i = 0; i < FLUSH_TURNS; i += 1) await nextTurn();
};

/** Tracks whether `promise` has settled, without leaving a rejection unhandled. */
function watch(promise: Promise<unknown>) {
  const state = { settled: false };
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  return state;
}

/** Runtime deps with a held SPIRE ensure; `guidanceRead` resolves when round 3 has started. */
function setup() {
  const guidanceRead = deferred<void>();
  const handler = (sql: string) => {
    if (sql.includes(GUIDANCE_SQL)) guidanceRead.resolve();
    return [];
  };
  const ensure = deferred<void>();
  const spire: SpireEntries = {
    ensureAgentEntry: vi.fn(() => ensure.promise),
    removeAgentEntry: vi.fn(() => Promise.resolve()),
  };
  const warn = vi.fn();
  const deps: RuntimeActivityDeps = {
    pool: fakePool({ handler }).pool,
    memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) },
    agents: { getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage' }) },
    spire,
    logger: { warn },
  };
  const registerFailed = () =>
    warn.mock.calls.filter((c) => (c[0] as { event: string }).event === REGISTER_FAILED);
  return { deps, ensure, spire, guidanceRead, registerFailed };
}

describe('buildContext SPIRE entry', () => {
  const unhandled = vi.fn();
  afterEach(() => {
    process.off('unhandledRejection', unhandled);
    unhandled.mockReset();
  });

  it('starts the ensure together with the first reads', async () => {
    const t = setup();
    const memoryStarted = deferred<void>();
    t.deps.memory.buildContext = vi.fn(() => {
      memoryStarted.resolve();
      return Promise.resolve({ turns: [], memoryItems: [] });
    });
    const out = createRuntimeActivities(t.deps).buildContext(REQ);
    const ensured = watch(t.ensure.promise);
    await memoryStarted.promise;
    expect(t.spire.ensureAgentEntry).toHaveBeenCalledWith(AGENT);
    expect(ensured.settled).toBe(false);
    t.ensure.resolve();
    await expect(out).resolves.toMatchObject({ instructions: 'i' });
  });

  it('runs every round while the ensure is slow, and returns only once it settles', async () => {
    const t = setup();
    const out = createRuntimeActivities(t.deps).buildContext(REQ);
    const returned = watch(out);
    await t.guidanceRead.promise;
    await flush();
    expect(returned.settled).toBe(false);
    t.ensure.resolve();
    await expect(out).resolves.toMatchObject({ instructions: 'i' });
  });

  it('logs one warning and returns the context when the ensure fails', async () => {
    const t = setup();
    const out = createRuntimeActivities(t.deps).buildContext(REQ);
    t.ensure.reject(new Error('spire down'));
    await expect(out).resolves.toMatchObject({ instructions: 'i' });
    expect(t.registerFailed()).toEqual([
      [
        { event: REGISTER_FAILED, agentId: AGENT, error: 'spire down' },
        'agent SPIRE entry registration failed; continuing without it',
      ],
    ]);
  });

  it('logs one warning and returns the context when the ensure throws synchronously', async () => {
    const t = setup();
    t.spire.ensureAgentEntry = vi.fn(() => {
      throw new Error('spire down');
    });
    await expect(createRuntimeActivities(t.deps).buildContext(REQ)).resolves.toMatchObject({
      instructions: 'i',
    });
    expect(t.registerFailed()).toEqual([
      [
        { event: REGISTER_FAILED, agentId: AGENT, error: 'spire down' },
        'agent SPIRE entry registration failed; continuing without it',
      ],
    ]);
  });

  it('throws a buildContext error at once and still logs the later ensure failure', async () => {
    process.on('unhandledRejection', unhandled);
    const t = setup();
    t.deps.agents.getAgent = vi.fn().mockRejectedValue(new Error('agent down'));
    const out = createRuntimeActivities(t.deps).buildContext(REQ);
    const ensured = watch(t.ensure.promise);
    await expect(out).rejects.toThrow('agent down');
    expect(ensured.settled).toBe(false);
    t.ensure.reject(new Error('spire down'));
    await flush();
    expect(t.registerFailed()).toHaveLength(1);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('ensures the entry on every task', async () => {
    const t = setup();
    t.ensure.resolve();
    const acts = createRuntimeActivities(t.deps);
    await acts.buildContext(REQ);
    await acts.buildContext(REQ);
    expect(t.spire.ensureAgentEntry).toHaveBeenCalledTimes(2);
  });

  it('builds the context without SPIRE when it is not configured', async () => {
    const t = setup();
    const deps = { ...t.deps, spire: undefined };
    await expect(createRuntimeActivities(deps).buildContext(REQ)).resolves.toMatchObject({
      instructions: 'i',
    });
    expect(t.spire.ensureAgentEntry).not.toHaveBeenCalled();
    expect(t.registerFailed()).toHaveLength(0);
  });
});
