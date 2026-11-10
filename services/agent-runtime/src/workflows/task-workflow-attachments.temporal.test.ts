import { attachmentRefSchema } from '@magnet/runtime-contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

describe.skipIf(!temporalEnabled)('taskWorkflow attachments', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.step.inputs.length = 0;
  });

  it(
    'hands the step the pinned attachment references, and no key (nor taint) without them',
    async () => {
      const ref = attachmentRefSchema.parse({
        path: 'uploads/report.pdf',
        version: 2,
        sha256: 'a'.repeat(64),
        name: 'report.pdf',
        mediaType: 'application/pdf',
        size: 1234,
      });
      await h.run(false, false, { attachments: [ref] });
      expect(h.step.inputs[0]?.attachments).toEqual([ref]);
      expect(h.step.inputs[0]).not.toHaveProperty('taint');
      await h.run(false);
      expect(h.step.inputs[1]).not.toHaveProperty('attachments');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'hands the step the alsoNamed handles, and no key without them',
    async () => {
      await h.run(false, false, { alsoNamed: ['b'] });
      expect(h.step.inputs[0]).toHaveProperty('alsoNamed', ['b']);
      await h.run(false);
      expect(h.step.inputs[1]).not.toHaveProperty('alsoNamed');
    },
    SERVER_TIMEOUT_MS,
  );
});
