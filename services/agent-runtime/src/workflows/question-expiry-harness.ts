import type { QuestionExpiryActivities } from '../question-expiry.js';

export interface ExpiryControl {
  outcome: 'expired' | 'answered';
  inputs: Parameters<QuestionExpiryActivities['expireQuestion']>[0][];
}

export const newExpiryControl = (): ExpiryControl => ({ outcome: 'expired', inputs: [] });

export function expiryActivities(control: ExpiryControl): QuestionExpiryActivities {
  return {
    expireQuestion: (i) => {
      control.inputs.push(i);
      return Promise.resolve({ outcome: control.outcome });
    },
  };
}
