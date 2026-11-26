import type { QuestionExpiryActivities } from '../question-expiry.js';

/** expireQuestion: answers `outcome` (default: nobody answered); `inputs` are its calls. */
export interface ExpiryControl {
  outcome: 'expired' | 'answered';
  inputs: Parameters<QuestionExpiryActivities['expireQuestion']>[0][];
}

/** A fresh control: the question expires, no call seen yet. */
export const newExpiryControl = (): ExpiryControl => ({ outcome: 'expired', inputs: [] });

/** The expireQuestion activity the harness serves: records the call, answers `control.outcome`. */
export function expiryActivities(control: ExpiryControl): QuestionExpiryActivities {
  return {
    expireQuestion: (i) => {
      control.inputs.push(i);
      return Promise.resolve({ outcome: control.outcome });
    },
  };
}
