/*
 * The clearTaskScratch activity the task workflow harness serves. Test-only. `scratch` is shared
 * by every harness of one test file (vitest isolates modules per file).
 */
import type { ScratchActivities, ScratchIds } from '../task-scratch-activity.js';

/** `impl` answers (default: cleared); `inputs` records every call, retries included. */
export const scratch: { impl: () => Promise<void>; inputs: ScratchIds[] } = {
  impl: () => Promise.resolve(),
  inputs: [],
};

export const scratchHarnessActivities: ScratchActivities = {
  clearTaskScratch: (ids) => {
    scratch.inputs.push(ids);
    return scratch.impl();
  },
};
