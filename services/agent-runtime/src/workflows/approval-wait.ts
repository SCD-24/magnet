import { condition, defineSignal, setHandler } from '@temporalio/workflow';
import { APPROVAL_RESOLVED_SIGNAL, APPROVAL_WAIT_MS } from '@magnet/runtime-contracts';
import type { ApprovalResolvedSignal } from '@magnet/runtime-contracts';

const approvalResolved = defineSignal<[ApprovalResolvedSignal]>(APPROVAL_RESOLVED_SIGNAL);

/** Recorded approval decisions for one workflow run. */
export interface ApprovalWaiter {
  /**
   * Resolves when every id has a decision, or after APPROVAL_WAIT_MS (whichever is first).
   * @returns false when the wait expired with a decision still missing.
   */
  waitForApprovals(ids: string[]): Promise<boolean>;
}

/**
 * Install the approvalResolved signal handler. Call at workflow start so early
 * signals are not lost. Later duplicate decisions for an id are ignored.
 * @returns a waiter over the recorded decisions.
 */
export function installApprovalHandler(): ApprovalWaiter {
  const decisions = new Map<string, boolean>();
  setHandler(approvalResolved, ({ approvalId, approved }) => {
    if (!decisions.has(approvalId)) decisions.set(approvalId, approved);
  });
  return {
    async waitForApprovals(ids) {
      return condition(() => ids.every((id) => decisions.has(id)), APPROVAL_WAIT_MS);
    },
  };
}
