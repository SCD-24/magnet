import { condition, defineSignal, setHandler } from '@temporalio/workflow';
import { APPROVAL_RESOLVED_SIGNAL, APPROVAL_WAIT_MS } from '@magnet/runtime-contracts';
import type { ApprovalResolvedSignal } from '@magnet/runtime-contracts';

const approvalResolved = defineSignal<[ApprovalResolvedSignal]>(APPROVAL_RESOLVED_SIGNAL);

export interface ApprovalWaiter {
  waitForApprovals(ids: string[]): Promise<boolean>;
}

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
