import type { Approval, DecisionInput } from '../api';
import type { PrAnswer } from '../approvalTypes';

export function asksOnce(approval: Approval): boolean {
  return approval.prStage === 'open_pr' && approval.prAskOnce === true;
}

export type Decide = (approve: boolean, alwaysAllow: boolean, prAnswer?: PrAnswer) => void;

export function approveWith(
  onDecide: Decide,
  approval: Approval,
  always: boolean,
  answer: PrAnswer,
): void {
  if (asksOnce(approval)) onDecide(true, always, answer);
  else onDecide(true, always);
}

export function withPrAnswer(input: DecisionInput, answer?: PrAnswer): DecisionInput {
  return answer && input.approve ? { ...input, prAnswer: answer } : input;
}
