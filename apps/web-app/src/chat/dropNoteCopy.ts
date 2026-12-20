import type { AGENT_MESSAGE_DROP_REASONS } from '@magnet/runtime-contracts';

export type DropReason = (typeof AGENT_MESSAGE_DROP_REASONS)[number];

export type GuardReason = 'taint_held' | 'guard_denied' | 'guard_unavailable';

export const DEFAULT_HOP_LIMIT = 3;
export const DEFAULT_WAKE_LIMIT = 10;

export function pauseLimit(reason: 'hop_limit' | 'wake_limit', limit?: number): number {
  if (limit !== undefined && Number.isInteger(limit) && limit > 0) return limit;
  return reason === 'hop_limit' ? DEFAULT_HOP_LIMIT : DEFAULT_WAKE_LIMIT;
}

export function waitingPhrase(handles: string[], unknown = 0): string {
  if (unknown > 0) {
    return unknown === 1 ? '1 agent is waiting.' : `${String(unknown)} agents are waiting.`;
  }
  if (handles.length === 1) return `${handles[0] ?? ''} is waiting.`;
  const last = handles[handles.length - 1] ?? '';
  return `${handles.slice(0, -1).join(', ')} and ${last} are waiting.`;
}

export function pauseNoteText(
  reason: 'hop_limit' | 'wake_limit',
  limit: number,
  waiting?: string,
): string {
  const n = String(pauseLimit(reason, limit));
  const who = waiting ? ` ${waiting}` : '';
  const first =
    reason === 'wake_limit'
      ? `Paused after ${n} agent turns so they don't loop.`
      : `Paused after ${n} agent-to-agent replies so they don't loop.`;
  return `${first}${who} Reply to continue.`;
}

const GUARD_UNAVAILABLE_HINT = 'Mention them again to retry.';

export const DROP_NOTE_TEXT: Record<DropReason, string> = {
  hop_limit: pauseNoteText('hop_limit', DEFAULT_HOP_LIMIT),
  wake_limit: pauseNoteText('wake_limit', DEFAULT_WAKE_LIMIT),
  fanout_limit: 'Stopped: this task sent too many messages',
  rate_limit: 'Stopped: hourly agent message limit reached',
  taint_held: 'A message to another agent was held because it was based on web content.',
  guard_denied: 'A message to another agent was blocked by policy.',
  guard_unavailable: `A message to another agent was not delivered because the policy check was unavailable. ${GUARD_UNAVAILABLE_HINT}`,
  no_active_version: 'An agent was not woken because it has no active version.',
  wake_coalesced:
    'An agent was not woken because it is still working on an earlier wake for the same work item.',
  recipient_opted_out: 'An agent was not woken because it does not have the work item tool.',
};

export function isDropReason(reason: string): reason is DropReason {
  return Object.hasOwn(DROP_NOTE_TEXT, reason);
}

export function isGuardReason(reason: string | undefined): reason is GuardReason {
  return reason === 'taint_held' || reason === 'guard_denied' || reason === 'guard_unavailable';
}

export function guardNoteText(reason: GuardReason, sender: string, recipient: string): string {
  const what = `${sender}'s message to ${recipient}`;
  if (reason === 'taint_held') return `${what} was held because it was based on web content.`;
  if (reason === 'guard_unavailable') {
    return `${what} was not delivered because the policy check was unavailable. ${GUARD_UNAVAILABLE_HINT}`;
  }
  return `${what} was blocked by policy.`;
}

export function isPauseReason(reason: string | undefined): boolean {
  return reason === 'hop_limit' || reason === 'wake_limit';
}

export function dropNoteText(reason: DropReason, limit?: number): string {
  if (reason === 'hop_limit' || reason === 'wake_limit') {
    return pauseNoteText(reason, pauseLimit(reason, limit));
  }
  return DROP_NOTE_TEXT[reason];
}

export const RESUME_COPY = {
  continue: 'Continue',
  resumed: 'Resumed',
  announced: 'Room resumed.',
  failed: "Couldn't continue. Try again.",
  skipped: (handle: string): string => `${handle} left the room and was skipped.`,
  unknownAgent: 'An agent',
} as const;

export const DROP_NOTE_FALLBACK = 'Stopped: a message to another agent was not delivered';
