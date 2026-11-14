import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

describe.skipIf(!temporalEnabled)('taskWorkflow continue', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);

  it(
    'runs a fresh step from the state of a step that ended with continue, with no wait',
    async () => {
      const state = {
        messages: [{ role: 'user', blocks: [{ type: 'text', text: 'earlier results' }] }],
        pending: [],
      };
      h.step.impl = (i: { resume?: unknown }) =>
        Promise.resolve(
          i.resume === undefined
            ? { kind: 'continue', state }
            : { kind: 'replied', replyEventId: 'R' },
        );
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
      expect(h.step.inputs[1]?.resume).toEqual(state);
      expect(h.calls).not.toContain('status:awaiting_approval');
      expect(h.calls).not.toContain('status:awaiting_control');
    },
    SERVER_TIMEOUT_MS,
  );
});
