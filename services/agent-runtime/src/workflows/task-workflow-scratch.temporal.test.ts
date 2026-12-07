import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { scratch } from './task-scratch-harness.js';
import { TASK_CANCEL_SIGNAL } from './task-cancel.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

const IDS = { userId: 'U', agentId: 'A', taskId: 'T' };

describe.skipIf(!temporalEnabled)('taskWorkflow scratch cleanup', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.calls.length = 0;
    h.events.length = 0;
    h.step.impl = () => Promise.resolve({ kind: 'replied', replyEventId: 'R' });
    scratch.inputs.length = 0;
    scratch.impl = () => Promise.resolve();
  });

  it(
    'clears the scratch folder of a completed task, then replays',
    async () => {
      const handle = await h.start();
      await expect(handle.result()).resolves.toEqual({ replyEventId: 'R' });
      expect(scratch.inputs).toEqual([IDS]);
      await expect(h.replay(await handle.fetchHistory())).resolves.toBeUndefined();
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'clears the scratch folder of a failed task',
    async () => {
      await expect(h.run(true)).rejects.toThrow();
      expect(h.calls).toContain('status:failed');
      expect(scratch.inputs).toEqual([IDS]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'clears the scratch folder of a cancelled task',
    async () => {
      let release = (): void => undefined;
      const running = new Promise<void>((reached) => {
        h.step.impl = () => {
          reached();
          return new Promise((resolve) => {
            release = () => resolve({ kind: 'replied', replyEventId: 'R' });
          });
        };
      });
      const handle = await h.start();
      await running;
      await handle.signal(TASK_CANCEL_SIGNAL, { reason: 'user' });
      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      release();
      expect((await handle.describe()).status.name).toBe('CANCELLED');
      expect(scratch.inputs).toEqual([IDS]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'keeps the outcome of a task whose clear keeps failing, after bounded attempts',
    async () => {
      scratch.impl = () => Promise.reject(new Error('computer_down'));
      const handle = await h.start();
      await expect(handle.result()).resolves.toEqual({ replyEventId: 'R' });
      expect((await handle.describe()).status.name).toBe('COMPLETED');
      expect(scratch.inputs).toHaveLength(3);
      expect(h.events.map((e) => e.type)).toEqual(['task.completed']);
      expect(h.calls).not.toContain('status:failed');
    },
    SERVER_TIMEOUT_MS,
  );
});
