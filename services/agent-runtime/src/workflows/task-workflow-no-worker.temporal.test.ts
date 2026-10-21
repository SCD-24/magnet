import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { NO_WORKER_ERROR } from './failure-reason.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

// #234: with no agent-worker polling its queue, the step must time out and the task must fail
// visibly (task.failed with a plain-words reason) instead of the chat showing 'working' forever.
describe.skipIf(!temporalEnabled)('taskWorkflow without an agent-worker', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ withWorker: false });
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);

  it(
    'fails the task with a no-worker reason once the step is not picked up',
    async () => {
      await expect(h.run(false)).rejects.toThrow();
      expect(h.calls).not.toContain('runAgentStep');
      expect(h.calls).toEqual([
        'status:running',
        'buildContext',
        'status:failed',
        'event:task.failed',
      ]);
      expect(h.events.at(-1)).toEqual({
        type: 'task.failed',
        payload: {
          taskId: 'T',
          threadId: 'TH',
          agentId: 'A',
          error: NO_WORKER_ERROR,
          code: 'no_worker',
        },
      });
    },
    SERVER_TIMEOUT_MS,
  );
});
