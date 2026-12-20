import { isGuardReason, type GuardReason } from './chatTypes';

export interface WorkItemNoteExtras {
  workItemId?: string;
}

export function workItemGuardNoteText(
  reason: GuardReason,
  sender: string,
  recipient: string,
): string {
  const what = `${sender}'s change to a work item did not wake ${recipient}`;
  if (reason === 'taint_held') {
    return `${what}: it was based on web content and is held. Approving this does not wake ${recipient}; ask the owner to re-run the transition.`;
  }
  if (reason === 'guard_unavailable') {
    return `${what}: the policy check was unavailable. Ask the owner to re-run the transition.`;
  }
  return `${what}: it was blocked by policy.`;
}

export function noActiveVersionNoteText(sender: string, recipient: string): string {
  return `${sender}'s change to a work item did not wake ${recipient}: ${recipient} has no active version. Fix the agent, then ask the owner to re-run the transition.`;
}

export function wakeCoalescedNoteText(sender: string, recipient: string): string {
  return `${sender}'s change to a work item did not wake ${recipient}: ${recipient} is still working on an earlier wake for it and was not shown this change. Ask ${recipient} to read the item again, or ask the owner to re-run the transition once it has finished.`;
}

export function recipientOptedOutNoteText(sender: string, recipient: string): string {
  return `${sender}'s change to a work item did not wake ${recipient}: ${recipient} does not have the work item tool. Turn the tool on for ${recipient} to let it be woken, then ask the owner to re-run the transition.`;
}

const NAMES_BOTH: ReadonlySet<string> = new Set([
  'no_active_version',
  'wake_coalesced',
  'recipient_opted_out',
]);

export function namesBothAgents(reason: string | undefined): boolean {
  return isGuardReason(reason) || (reason !== undefined && NAMES_BOTH.has(reason));
}
