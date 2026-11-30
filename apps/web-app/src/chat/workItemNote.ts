import { isGuardReason, type GuardReason } from './chatTypes';

/** What a Guard note of a stopped work-item wake carries. */
export interface WorkItemNoteExtras {
  /** The work item the stopped wake was for; approving its Guard card does not wake the agent. */
  workItemId?: string;
}

/**
 * Copy of a guard note for a work-item wake. The state the agent set is kept; approving the Guard
 * card does not wake the recipient (nothing resumes a held work-item wake yet), so the note says
 * what to do instead of promising a wake.
 */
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

/**
 * Copy of the note for a work-item wake that skipped a recipient with no active version. Nothing
 * was asked of the Guard: the agent could not be given a task, the others were woken as usual.
 */
export function noActiveVersionNoteText(sender: string, recipient: string): string {
  return `${sender}'s change to a work item did not wake ${recipient}: ${recipient} has no active version. Fix the agent, then ask the owner to re-run the transition.`;
}

/**
 * Copy of the note for a work-item wake skipped because the recipient still has an unfinished wake
 * for the item. That earlier task was shown the item at its own wake, so it does not see this
 * change: the note says so and what to do, instead of implying nothing was lost.
 */
export function wakeCoalescedNoteText(sender: string, recipient: string): string {
  return `${sender}'s change to a work item did not wake ${recipient}: ${recipient} is still working on an earlier wake for it and was not shown this change. Ask ${recipient} to read the item again, or ask the owner to re-run the transition once it has finished.`;
}

/** The reasons whose note names the sender and the recipient: the Guard's, no active version, and a coalesced wake. */
export function namesBothAgents(reason: string | undefined): boolean {
  return isGuardReason(reason) || reason === 'no_active_version' || reason === 'wake_coalesced';
}
