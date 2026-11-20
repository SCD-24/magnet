import type { Approval, DecisionInput } from '../api';
import type { PrAnswer } from '../approvalTypes';

/**
 * Whether the user may answer once to stop being asked: an ask-once approval of opening a pull
 * request. A merge is never ask-once.
 * @param approval - the approval.
 * @returns true when the card offers the choice.
 */
export function asksOnce(approval: Approval): boolean {
  return approval.prStage === 'open_pr' && approval.prAskOnce === true;
}

/** The decision callback of an approval card. */
export type Decide = (approve: boolean, alwaysAllow: boolean, prAnswer?: PrAnswer) => void;

/**
 * Approves: the choice is passed only for an ask-once approval, so every other approval is
 * decided exactly as before.
 * @param onDecide - the card's decision callback.
 * @param approval - the approval.
 * @param always - whether "Always allow" is ticked.
 * @param answer - the shown choice.
 */
export function approveWith(
  onDecide: Decide,
  approval: Approval,
  always: boolean,
  answer: PrAnswer,
): void {
  if (asksOnce(approval)) onDecide(true, always, answer);
  else onDecide(true, always);
}

/**
 * Adds the choice to the body of an approving decision; a denial and an absent choice stay as
 * they are.
 * @param input - the decision body.
 * @param answer - the choice, when there is one.
 * @returns the body to post.
 */
export function withPrAnswer(input: DecisionInput, answer?: PrAnswer): DecisionInput {
  return answer && input.approve ? { ...input, prAnswer: answer } : input;
}
