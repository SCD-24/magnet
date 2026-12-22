import type { StepUsage } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ResultStore, Stored } from './checkpoint.js';
import { HEARTBEAT_DETAILS_LIMIT_BYTES, fitHeartbeat } from './heartbeat-fit.js';

const USAGE: StepUsage = {
  model: 'm',
  provider: 'p',
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsdMicros: 10,
  pricingKnown: true,
};

function makeStored(
  key: string,
  payloads: { roundIndex: number; toolUseId: string; content: string }[],
): Stored {
  return {
    version: 1,
    key,
    usage: USAGE,
    rounds: payloads.map(({ roundIndex, toolUseId, content }) => ({
      roundIndex,
      assistant: [{ type: 'tool_use', id: toolUseId, name: 'read', input: {} }],
      results: [{ toolUseId, content, isError: false }],
    })),
  };
}

describe('fitHeartbeat', () => {
  it('stores spilled results under distinct per-task, per-round, per-tool keys', async () => {
    const putKeys: string[] = [];
    const store: ResultStore = {
      refOf: (k) => `ref:${k}`,
      put: vi.fn((k: string) => {
        putKeys.push(k);
        return Promise.resolve(`ref:${k}`);
      }),
      get: vi.fn(() => Promise.resolve(undefined)),
      remove: vi.fn(() => Promise.resolve()),
    };
    const big = 'x'.repeat(160_000);
    const taskA = makeStored('task-a/0', [
      { roundIndex: 0, toolUseId: 'tu-1', content: big },
      { roundIndex: 1, toolUseId: 'tu-2', content: big },
    ]);
    const taskB = makeStored('task-b/0', [
      { roundIndex: 0, toolUseId: 'tu-1', content: big },
      { roundIndex: 1, toolUseId: 'tu-2', content: big },
    ]);

    const fittedA = await fitHeartbeat(taskA, 'task-a/0', store);
    const fittedB = await fitHeartbeat(taskB, 'task-b/0', store);

    expect(fittedA.rounds[0]?.results[0]?.ref).toBe('ref:task-a/0/0/tu-1');
    expect(fittedB.rounds[0]?.results[0]?.ref).toBe('ref:task-b/0/0/tu-1');
    expect(new Set(putKeys).size).toBe(putKeys.length);
    expect(putKeys).not.toContain('//');
  });

  it('includes the byte limit in the error when non-spillable fields exceed the cap', async () => {
    const store: ResultStore = {
      refOf: (k) => `ref:${k}`,
      put: vi.fn((k: string) => Promise.resolve(`ref:${k}`)),
      get: vi.fn(() => Promise.resolve(undefined)),
      remove: vi.fn(() => Promise.resolve()),
    };
    const hugePrompt = 'y'.repeat(HEARTBEAT_DETAILS_LIMIT_BYTES + 1024);
    const oversized: Stored = {
      version: 1,
      key: 'task-c/0',
      usage: USAGE,
      rounds: [
        {
          roundIndex: 0,
          assistant: [{ type: 'text', text: hugePrompt }],
          results: [{ toolUseId: 'tu-1', content: 'tiny', isError: false }],
        },
      ],
    };

    await expect(fitHeartbeat(oversized, 'task-c/0', store)).rejects.toThrow(
      `heartbeat details would exceed ${String(HEARTBEAT_DETAILS_LIMIT_BYTES)} bytes`,
    );
  });
});
