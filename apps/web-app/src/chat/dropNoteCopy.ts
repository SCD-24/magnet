import type { AGENT_MESSAGE_DROP_REASONS } from '@magnet/runtime-contracts';

/** Why the loop guard refused or dropped an agent message (the contract's AGENT_MESSAGE_DROP_REASONS). */
export type DropReason = (typeof AGENT_MESSAGE_DROP_REASONS)[number];

/** The reasons where the Policy Guard stopped a wake (held, blocked, or could not be asked). */
export type GuardReason = 'taint_held' | 'guard_denied' | 'guard_unavailable';

/** Limits the platform enforces by default; the copy names them when the event carries no limit. */
export const DEFAULT_HOP_LIMIT = 3;
export const DEFAULT_WAKE_LIMIT = 10;

/**
 * The limit a pause note names: the event's limit when it is a positive integer, else the
 * reason's default (a note never says "after 0").
 * @param reason - hop_limit or wake_limit.
 * @param limit - the event's limit, when it carries one.
 */
export function pauseLimit(reason: 'hop_limit' | 'wake_limit', limit?: number): number {
  if (limit !== undefined && Number.isInteger(limit) && limit > 0) return limit;
  return reason === 'hop_limit' ? DEFAULT_HOP_LIMIT : DEFAULT_WAKE_LIMIT;
}

/**
 * Who is waiting after a pause: named handles, or a count when a name is unknown.
 * @param handles - formatted handles of the held agents.
 * @param unknown - how many held agents could not be named; when above 0 the count form is used.
 */
export function waitingPhrase(handles: string[], unknown = 0): string {
  if (unknown > 0) {
    return unknown === 1 ? '1 agent is waiting.' : `${String(unknown)} agents are waiting.`;
  }
  if (handles.length === 1) return `${handles[0] ?? ''} is waiting.`;
  const last = handles[handles.length - 1] ?? '';
  return `${handles.slice(0, -1).join(', ')} and ${last} are waiting.`;
}

/**
 * Copy of a pause note.
 * @param reason - why the room paused: agent-to-agent replies (hop_limit) or agent turns (wake_limit).
 * @param limit - the limit after which the room paused; when not a positive integer the reason's default is used.
 * @param waiting - optional "who is waiting" sentence.
 */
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

/** Retry hint closing the guard_unavailable notes. */
const GUARD_UNAVAILABLE_HINT = 'Mention them again to retry.';

/** Copy of the note each drop reason shows in the sender's thread (default limits). */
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

/** True when the string is a reason the platform records (mirrors AGENT_MESSAGE_DROP_REASONS). */
export function isDropReason(reason: string): reason is DropReason {
  return Object.hasOwn(DROP_NOTE_TEXT, reason);
}

/** The reasons where the Policy Guard stopped a wake; their note names both agents. */
export function isGuardReason(reason: string | undefined): reason is GuardReason {
  return reason === 'taint_held' || reason === 'guard_denied' || reason === 'guard_unavailable';
}

/**
 * Copy of a guard note naming the agents, e.g. "@a's message to @b was held because it was based
 * on web content." The wake that was stopped needs no reply, so it is a plain note.
 * @param reason - taint_held, guard_denied or guard_unavailable.
 * @param sender - handle of the agent whose message was stopped.
 * @param recipient - handle of the agent that was not woken.
 */
export function guardNoteText(reason: GuardReason, sender: string, recipient: string): string {
  const what = `${sender}'s message to ${recipient}`;
  if (reason === 'taint_held') return `${what} was held because it was based on web content.`;
  if (reason === 'guard_unavailable') {
    return `${what} was not delivered because the policy check was unavailable. ${GUARD_UNAVAILABLE_HINT}`;
  }
  return `${what} was blocked by policy.`;
}

/** The two reasons that pause a conversation until the user replies; their note is announced. */
export function isPauseReason(reason: string | undefined): boolean {
  return reason === 'hop_limit' || reason === 'wake_limit';
}

/**
 * Copy of the note for a drop reason.
 * @param reason - the event's reason.
 * @param limit - the event's limit, when it carries one (names N in the pause notes).
 */
export function dropNoteText(reason: DropReason, limit?: number): string {
  if (reason === 'hop_limit' || reason === 'wake_limit') {
    return pauseNoteText(reason, pauseLimit(reason, limit));
  }
  return DROP_NOTE_TEXT[reason];
}

/** Copy of the Continue control under a room's hop_limit pause note. */
export const RESUME_COPY = {
  continue: 'Continue',
  resumed: 'Resumed',
  announced: 'Room resumed.',
  failed: "Couldn't continue. Try again.",
  /** Line naming one held agent that left the room, e.g. "@a left the room and was skipped." */
  skipped: (handle: string): string => `${handle} left the room and was skipped.`,
  /** Name of a skipped agent this client does not know. */
  unknownAgent: 'An agent',
} as const;

/** Copy of the note for a drop reason this client does not know. */
export const DROP_NOTE_FALLBACK = 'Stopped: a message to another agent was not delivered';
