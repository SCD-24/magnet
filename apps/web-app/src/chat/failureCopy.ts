/** Reason codes a task.failed event may carry in payload.code. */
export const FAILURE_CODES = [
  'no_worker',
  'provider',
  'auth',
  'unknown',
  'output_limit',
  'no_active_version',
] as const;

/** Why a task failed, as the Platform reports it. */
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Outcomes shown in a failure card: a reported failure code, or the client-side stall. */
export type OutcomeKind = FailureCode | 'stalled';

/** What the card offers as its primary action. */
export type FailureAction = 'retry' | 'settings';

/** Copy of one failure card. */
export interface FailureCopy {
  /** The one sentence of the card. */
  message: string;
  /** Optional second line under the message, in muted text. */
  hint?: string;
  /** 'settings' replaces Retry with a link to Settings (the fix is not a resend). */
  action: FailureAction;
}

/** Muted note shown after the user cancels a pending turn. */
export const CANCELLED_TEXT = 'Stopped.';

/** Muted text while the agent has been working for a while. */
export const STILL_WORKING_TEXT = 'Still working…';

/** Muted text while the message waits behind an earlier task of the same agent. */
export const QUEUED_TEXT = 'Queued: waiting for the current task to finish.';

/** Muted text while the turn waits for the user's approval. */
export const WAITING_TEXT = 'Waiting for your approval.';

const CLOCK_FORMAT = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

/**
 * Muted text while a task is paused because the user holds its agent's desktop.
 * @param since - ISO time the user took over; an unreadable time reads as now.
 * @returns e.g. 'Paused while you control the desktop (since 10:42). Hand back control to continue.'
 */
export function pausedText(since: string): string {
  const at = new Date(since);
  const time = CLOCK_FORMAT.format(Number.isNaN(at.getTime()) ? new Date() : at);
  return `Paused while you control the desktop (since ${time}). Hand back control to continue.`;
}

/** Line added to a failure card after the same message failed again three times in a row. */
export const STILL_FAILING_TEXT = 'Still failing. Try again later or check service status.';

/** Retries of one message after which the card adds STILL_FAILING_TEXT. */
export const STILL_FAILING_AFTER = 3;

/**
 * Parses the code of a task.failed payload.
 * @param value - payload.code, if any.
 * @returns the code; a missing or unrecognised one is 'unknown'.
 */
export function parseFailureCode(value: unknown): FailureCode {
  return FAILURE_CODES.find((code) => code === value) ?? 'unknown';
}

/** Lowest and highest HTTP status the card will show. */
const HTTP_STATUS_MIN = 100;
const HTTP_STATUS_MAX = 599;

/** The status the model gateway puts at the end of its failure message: '… (HTTP 429)'. */
const TRAILING_HTTP_STATUS = /\(HTTP (\d{3})\)$/;

function validStatus(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= HTTP_STATUS_MIN &&
    value <= HTTP_STATUS_MAX
    ? value
    : undefined;
}

/**
 * The HTTP status the model provider answered with, for Details. Only ever a number: the
 * payload's numeric `upstreamStatus` when the backend sends one, else the three digits the
 * gateway ends its `error` with ('model provider rate limited (HTTP 429)'). No other part of
 * `error` is read or kept.
 * @param payload - task.failed payload.
 * @returns the status (100 to 599), or undefined when there is none.
 */
export function parseUpstreamStatus(payload: Record<string, unknown>): number | undefined {
  const direct = validStatus(payload.upstreamStatus);
  if (direct !== undefined) return direct;
  const error = payload.error;
  if (typeof error !== 'string') return undefined;
  const digits = TRAILING_HTTP_STATUS.exec(error.trimEnd())?.[1];
  return digits === undefined ? undefined : validStatus(Number(digits));
}

/**
 * Accessible label of the typing indicator.
 * @param handle - formatted handle, e.g. '@atlas'.
 * @returns the label.
 */
export function thinkingLabel(handle: string): string {
  return `${handle} is thinking…`;
}

/** Handles the callers pass when they do not know the agent. */
const UNKNOWN_HANDLES: readonly string[] = ['The agent', 'Agent'];

const COPY: Record<OutcomeKind, (handle: string) => FailureCopy> = {
  no_worker: (handle) => ({
    message: `${handle} couldn't start. The agent service may be down.`,
    action: 'retry',
  }),
  provider: () => ({ message: "The model provider didn't respond.", action: 'retry' }),
  auth: () => ({
    message: "Magnet couldn't reach the model. Check the API key in Settings.",
    action: 'settings',
  }),
  output_limit: (handle) => ({
    message: `${handle} ran out of room before replying.`,
    action: 'retry',
  }),
  no_active_version: (handle) => ({
    message: `${UNKNOWN_HANDLES.includes(handle) ? 'This agent' : handle} has no active version, so it did not get your message.`,
    hint: 'Nothing was sent to it. Fix the agent, then send your message again.',
    action: 'retry',
  }),
  stalled: (handle) => ({ message: `No response from ${handle}.`, action: 'retry' }),
  unknown: (handle) => ({
    message: `Something went wrong and ${handle} stopped.`,
    action: 'retry',
  }),
};

/**
 * The words of a failure card. Never contains raw error text from the backend.
 * @param kind - reported failure code or 'stalled'.
 * @param handle - formatted handle, e.g. '@atlas'.
 * @returns the message and action.
 */
export function failureCopy(kind: OutcomeKind, handle: string): FailureCopy {
  return COPY[kind](handle);
}

/**
 * What a screen reader hears for a failure: the message, then its hint when it has one.
 * @param kind - reported failure code or 'stalled'.
 * @param handle - formatted handle, e.g. '@atlas'.
 * @returns one string, announced once.
 */
export function failureAnnouncement(kind: OutcomeKind, handle: string): string {
  const { message, hint } = failureCopy(kind, handle);
  return hint ? message + ' ' + hint : message;
}
