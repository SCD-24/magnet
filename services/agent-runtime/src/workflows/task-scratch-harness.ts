import type { ScratchActivities, ScratchIds } from '../task-scratch-activity.js';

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
