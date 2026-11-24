import { Readable } from 'node:stream';
import { ObjectStoreError } from '@magnet/db';
import type { SharedFilesStore } from '@magnet/db';
import type { StepUsage } from '@magnet/runtime-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKPOINT_INLINE_LIMIT_BYTES,
  CHECKPOINT_OBJECT_PREFIX,
  heartbeatCheckpoint,
  memoryCheckpoint,
  memoryResultStore,
  sharedFilesResultStore,
  unavailableResultStore,
} from './checkpoint.js';
import type { CheckpointRound, ResultStore } from './checkpoint.js';
import { HEARTBEAT_DETAILS_LIMIT_BYTES } from './heartbeat-fit.js';
import { withIntents } from './step-checkpoint.js';
import type { RoundIntent } from './step-checkpoint.js';

const heartbeat = vi.fn();
let heartbeatDetails: unknown;
vi.mock('@temporalio/activity', () => ({
  Context: {
    current: () => ({ info: { heartbeatDetails }, heartbeat }),
  },
}));

const usage: StepUsage = {
  model: 'm',
  provider: 'p',
  inputTokens: 3,
  outputTokens: 4,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsdMicros: 70,
  pricingKnown: true,
};

const round = (roundIndex: number, content = 'small'): CheckpointRound => ({
  roundIndex,
  assistant: [
    { type: 'text', text: 'calling' },
    { type: 'tool_use', id: `u${String(roundIndex)}`, name: 'echo', input: { a: 1 } },
  ],
  results: [{ type: 'tool_result', toolUseId: `u${String(roundIndex)}`, content, isError: false }],
});

afterEach(() => {
  vi.useRealTimers();
  heartbeat.mockReset();
  heartbeatDetails = undefined;
});

describe('memoryCheckpoint', () => {
  it('has nothing to load before a round is saved', async () => {
    expect(await memoryCheckpoint('k').load()).toBeUndefined();
  });

  it('loads the saved rounds and usage in a later attempt sharing the details', async () => {
    const first = memoryCheckpoint('k');
    await first.save(round(0), usage);
    await first.save(round(1, 'second'), { ...usage, inputTokens: 6 });
    const retry = memoryCheckpoint('k', { details: first.details });
    const loaded = await retry.load();
    expect(loaded?.rounds).toEqual([round(0), round(1, 'second')]);
    expect(loaded?.usage).toEqual({ ...usage, inputTokens: 6 });
  });

  it('stores a screenshot as a detached marker and keeps the result taint', async () => {
    const shot = round(0, 'Screenshot of the desktop attached.');
    shot.results = [
      {
        ...shot.results[0]!,
        taint: ['web'],
        parts: [{ type: 'image', mediaType: 'image/png', dataBase64: 'SECRETPIXELS' }],
      },
    ];
    const first = memoryCheckpoint('k');
    await first.save(shot, usage);
    expect(JSON.stringify(first.details.value)).not.toContain('SECRETPIXELS');
    const loaded = await memoryCheckpoint('k', { details: first.details }).load();
    const result = loaded?.rounds[0]?.results[0];
    expect(result?.parts).toBeUndefined();
    expect(result?.content).toContain('no longer attached');
    expect(result?.content).not.toContain('desktop attached');
    expect(result?.taint).toEqual(['web']);
  });

  it('keeps appending after a load instead of starting over', async () => {
    const first = memoryCheckpoint('k');
    await first.save(round(0), usage);
    const retry = memoryCheckpoint('k', { details: first.details });
    await retry.load();
    await retry.save(round(1), usage);
    const third = await memoryCheckpoint('k', { details: first.details }).load();
    expect(third?.rounds.map((r) => r.roundIndex)).toEqual([0, 1]);
  });

  it('ignores a checkpoint written for another step', async () => {
    const first = memoryCheckpoint('a');
    await first.save(round(0), usage);
    expect(await memoryCheckpoint('b', { details: first.details }).load()).toBeUndefined();
  });

  it('ignores unreadable details', async () => {
    for (const value of [undefined, null, 'x', { version: 2 }, { version: 1, key: 'k' }]) {
      expect(await memoryCheckpoint('k', { details: { value } }).load()).toBeUndefined();
    }
  });

  it('ignores a checkpoint whose rounds have a gap', async () => {
    const first = memoryCheckpoint('k');
    await first.save(round(1), usage);
    expect(await memoryCheckpoint('k', { details: first.details }).load()).toBeUndefined();
  });
});

describe('results over the inline limit', () => {
  const big = 'é'.repeat(CHECKPOINT_INLINE_LIMIT_BYTES);

  it('are stored by reference and read back identical', async () => {
    const store = memoryResultStore();
    const first = memoryCheckpoint('k', { store });
    await first.save(round(0, big), usage);
    expect(store.size()).toBe(1);
    expect(JSON.stringify(first.details.value)).not.toContain(big);
    const loaded = await memoryCheckpoint('k', { store, details: first.details }).load();
    expect(loaded?.rounds[0]?.results[0]?.content).toBe(big);
    expect(loaded?.rounds[0]).toEqual(round(0, big));
  });

  it('keep results of exactly the limit inline', async () => {
    const store = memoryResultStore();
    const exact = 'a'.repeat(CHECKPOINT_INLINE_LIMIT_BYTES);
    const cp = memoryCheckpoint('k', { store });
    await cp.save(round(0, exact), usage);
    expect(store.size()).toBe(0);
    expect(JSON.stringify(cp.details.value)).toContain(exact);
  });

  it('measure bytes, not characters', async () => {
    const store = memoryResultStore();
    const cp = memoryCheckpoint('k', { store });
    await cp.save(round(0, 'é'.repeat(CHECKPOINT_INLINE_LIMIT_BYTES / 2 + 1)), usage);
    expect(store.size()).toBe(1);
  });

  it('drop the checkpoint when a reference no longer resolves', async () => {
    const store = memoryResultStore();
    const first = memoryCheckpoint('k', { store });
    await first.save(round(0, big), usage);
    const lost = memoryCheckpoint('k', { store: memoryResultStore(), details: first.details });
    expect(await lost.load()).toBeUndefined();
  });

  it('are removed from the store on discard', async () => {
    const store = memoryResultStore();
    const cp = memoryCheckpoint('k', { store });
    await cp.save(round(0, big), usage);
    await cp.discard();
    expect(store.size()).toBe(0);
  });
});

describe('heartbeat details size', () => {
  const medium = 'm'.repeat(CHECKPOINT_INLINE_LIMIT_BYTES - 1);
  const detailBytes = (cp: { details: { value: unknown } }) =>
    Buffer.byteLength(JSON.stringify(cp.details.value));

  it('stay within the limit over many rounds by moving the oldest results to the store', async () => {
    const store = memoryResultStore();
    const cp = memoryCheckpoint('k', { store });
    const rounds = 80;
    for (let i = 0; i < rounds; i += 1) {
      await cp.save(round(i, medium), usage);
      expect(detailBytes(cp)).toBeLessThanOrEqual(HEARTBEAT_DETAILS_LIMIT_BYTES);
    }
    expect(store.size()).toBeGreaterThan(0);
    const loaded = await memoryCheckpoint('k', { store, details: cp.details }).load();
    expect(loaded?.rounds).toHaveLength(rounds);
    expect(
      loaded?.rounds.every((r, i) => r.results[0]?.content === medium && r.roundIndex === i),
    ).toBe(true);
    await cp.discard();
    expect(store.size()).toBe(0);
  });

  it('keep every result inline while the details are within the limit', async () => {
    const store = memoryResultStore();
    const cp = memoryCheckpoint('k', { store });
    for (let i = 0; i < 5; i += 1) await cp.save(round(i, medium), usage);
    expect(store.size()).toBe(0);
  });

  it('fail the save, and keep the earlier details, when there is no store to move results to', async () => {
    const cp = memoryCheckpoint('k', { store: unavailableResultStore() });
    let saved = 0;
    let failure: unknown;
    for (let i = 0; i < 80 && failure === undefined; i += 1) {
      try {
        await cp.save(round(i, medium), usage);
        saved += 1;
      } catch (error) {
        failure = error;
      }
    }
    expect(String(failure)).toContain('no shared-files store');
    expect(saved).toBeGreaterThan(0);
    expect(detailBytes(cp)).toBeLessThanOrEqual(HEARTBEAT_DETAILS_LIMIT_BYTES);
    const loaded = await memoryCheckpoint('k', { details: cp.details }).load();
    expect(loaded?.rounds).toHaveLength(saved);
  });

  it('fail the save and remove what it moved when the messages alone are over the limit', async () => {
    const store = memoryResultStore();
    const cp = memoryCheckpoint('k', { store });
    await cp.save(round(0, medium), usage);
    const huge: CheckpointRound = {
      roundIndex: 1,
      assistant: [{ type: 'text', text: 't'.repeat(HEARTBEAT_DETAILS_LIMIT_BYTES) }],
      results: [],
    };
    await expect(cp.save(huge, usage)).rejects.toThrow('would exceed');
    expect(store.size()).toBe(0);
    const loaded = await memoryCheckpoint('k', { store, details: cp.details }).load();
    expect(loaded?.rounds).toHaveLength(1);
  });
});

/** One in-memory bucket behind any number of store clients, like MinIO behind several workers. */
function fakeBucket(): { objects: Map<string, Buffer>; client(): SharedFilesStore } {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    client: () => ({
      put: (key, body) => {
        objects.set(key, Buffer.from(body));
        return Promise.resolve();
      },
      delete: (key) => {
        objects.delete(key);
        return Promise.resolve();
      },
      get: (key) => {
        const body = objects.get(key);
        if (body === undefined) return Promise.reject(new ObjectStoreError('missing', 404));
        return Promise.resolve(Readable.from([body]));
      },
    }),
  };
}

describe('sharedFilesResultStore', () => {
  const big = 'é'.repeat(CHECKPOINT_INLINE_LIMIT_BYTES);

  it('lets a retry on another worker (a fresh store client) read the result', async () => {
    const bucket = fakeBucket();
    const first = memoryCheckpoint('k', { store: sharedFilesResultStore(bucket.client()) });
    await first.save(round(0, big), usage);
    expect([...bucket.objects.keys()]).toEqual([
      expect.stringMatching(new RegExp(`^${CHECKPOINT_OBJECT_PREFIX}/[0-9a-f]{64}$`)),
    ]);
    const elsewhere = sharedFilesResultStore(bucket.client());
    const loaded = await memoryCheckpoint('k', { store: elsewhere, details: first.details }).load();
    expect(loaded?.rounds[0]).toEqual(round(0, big));
    await first.discard();
    expect(bucket.objects.size).toBe(0);
  });

  it('drops the checkpoint when the object is gone, and rethrows other store failures', async () => {
    const bucket = fakeBucket();
    const first = memoryCheckpoint('k', { store: sharedFilesResultStore(bucket.client()) });
    await first.save(round(0, big), usage);
    bucket.objects.clear();
    const retry = memoryCheckpoint('k', {
      store: sharedFilesResultStore(bucket.client()),
      details: first.details,
    });
    expect(await retry.load()).toBeUndefined();
    const down: SharedFilesStore = {
      ...bucket.client(),
      get: () => Promise.reject(new ObjectStoreError('unreachable')),
    };
    const ref = await sharedFilesResultStore(bucket.client()).put('x', 'y');
    await expect(sharedFilesResultStore(down).get(ref)).rejects.toThrow('unreachable');
  });

  it('does not resolve a reference that is not one it handed out', async () => {
    const bucket = fakeBucket();
    bucket.objects.set('etc/passwd', Buffer.from('secret'));
    const store = sharedFilesResultStore(bucket.client());
    expect(await store.get('../../etc/passwd')).toBeUndefined();
    expect(await store.get('0'.repeat(64))).toBeUndefined();
    await expect(store.remove('../x')).resolves.toBeUndefined();
    expect(bucket.objects.size).toBe(1);
  });
});

describe('without a shared-files store', () => {
  it('checkpoints small rounds, refuses an oversized one and saves nothing after it', async () => {
    const cp = memoryCheckpoint('k', { store: unavailableResultStore() });
    await cp.save(round(0), usage);
    await expect(
      cp.save(round(1, 'x'.repeat(CHECKPOINT_INLINE_LIMIT_BYTES + 1)), usage),
    ).rejects.toThrow('no shared-files store');
    await expect(cp.save(round(2), usage)).rejects.toThrow('earlier round');
    const loaded = await memoryCheckpoint('k', { details: cp.details }).load();
    expect(loaded?.rounds.map((r) => r.roundIndex)).toEqual([0]);
  });
});

describe('round intents', () => {
  const intent = (roundIndex: number): RoundIntent => ({
    roundIndex,
    round: 1 + 2 * roundIndex,
    assistant: round(roundIndex).assistant,
    usage,
  });
  const intents = (store: ResultStore, key = 'k') =>
    withIntents(memoryCheckpoint(key, { store }), store, key);

  it('are read back by key in a later attempt with a fresh store client, and removed on discard', async () => {
    const bucket = fakeBucket();
    const first = intents(sharedFilesResultStore(bucket.client()));
    await first.saveIntent(intent(0));
    await first.saveIntent(intent(1));
    const retry = intents(sharedFilesResultStore(bucket.client()));
    expect(await retry.loadIntent(1)).toEqual(intent(1));
    expect(await retry.loadIntent(2)).toBeUndefined();
    const other = intents(sharedFilesResultStore(bucket.client()), 'other');
    expect(await other.loadIntent(1)).toBeUndefined();
    // The retry only looked at rounds 1 and 2, yet removes the intent of round 0 as well.
    await retry.discard();
    expect(bucket.objects.size).toBe(0);
  });

  it('ignore an unreadable intent', async () => {
    const store = memoryResultStore();
    await store.put('k/intent/0', 'not json');
    await store.put('k/intent/1', JSON.stringify(intent(2)));
    const cp = intents(store);
    expect(await cp.loadIntent(0)).toBeUndefined();
    expect(await cp.loadIntent(1)).toBeUndefined();
  });

  it('are not frozen without a shared-files store (a known gap: a retry calls the model again)', async () => {
    const cp = intents(unavailableResultStore());
    await expect(cp.saveIntent(intent(0))).resolves.toBe(false);
    expect(await cp.loadIntent(0)).toBeUndefined();
  });

  it('fail the save when the store cannot keep them', async () => {
    const store = { ...memoryResultStore(), put: () => Promise.reject(new Error('s3 down')) };
    await expect(intents(store).saveIntent(intent(0))).rejects.toThrow('s3 down');
  });
});

describe('keepAlive', () => {
  it('heartbeats on an interval until stopped', () => {
    vi.useFakeTimers();
    const cp = memoryCheckpoint('k');
    const stop = cp.keepAlive(1000);
    vi.advanceTimersByTime(3000);
    expect(cp.heartbeats()).toBe(3);
    stop();
    vi.advanceTimersByTime(3000);
    expect(cp.heartbeats()).toBe(3);
  });
});

describe('heartbeatCheckpoint', () => {
  it('saves into the activity heartbeat and a retry reads it back from heartbeatDetails', async () => {
    const store = memoryResultStore();
    await heartbeatCheckpoint('k', store).save(round(0), usage);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    heartbeatDetails = heartbeat.mock.calls[0]?.[0] as unknown;
    const loaded = await heartbeatCheckpoint('k', store).load();
    expect(loaded?.rounds).toEqual([round(0)]);
    expect(loaded?.usage).toEqual(usage);
  });

  it('starts empty on the first attempt', async () => {
    expect(await heartbeatCheckpoint('k', memoryResultStore()).load()).toBeUndefined();
  });
});
