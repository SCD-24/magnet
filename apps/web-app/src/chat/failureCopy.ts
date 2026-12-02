import type { AliveStatus, RetryReason } from '@magnet/runtime-contracts';

/** Reason codes a task.failed event may carry in payload.code. */
export const FAILURE_CODES = [
  'no_worker',
  'provider',
  'auth',
  'unknown',
  'output_limit',
  'no_active_version',
  'budget',
  'context_too_long',
  'too_many_tools',
] as const;

/** Why a task failed, as the Platform reports it. */
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Outcomes shown in a failure card: a reported failure code, or the client-side stall. */
export type OutcomeKind = FailureCode | 'stalled';

/** What the card offers as its primary action. */
export type FailureAction = 'retry' | 'settings' | 'agent-budget' | 'none';

/** Copy of one failure card. */
export interface FailureCopy {
  /** The one sentence of the card. */
  message: string;
  /** Optional second line under the message, in muted text. */
  hint?: string;
  /**
   * 'settings' replaces Retry with a link to the model provider Settings, 'agent-budget' with a
   * link to the agent budget Settings (the fix is not a resend), 'none' shows no primary action
   * (a resend fails the same way).
   */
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

/** Muted text while the turn waits for the user's answer to the agent's question. */
export const QUESTION_WAIT_TEXT = 'Waiting for your answer.';

/**
 * Muted text while a message is held because its agent waits for the user's answer to a question.
 * @param handle - the agent's handle, e.g. '@scout'.
 * @returns e.g. 'Queued: @scout is waiting for your answer above.'
 */
export function queuedBehindQuestionText(handle: string): string {
  return `Queued: ${handle} is waiting for your answer above.`;
}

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
 * What a task.failed payload says beyond its code.
 * @param payload - task.failed payload.
 * @returns the recorded `error` message (non-empty text only) and the provider's HTTP status.
 */
export function parseFailureFacts(payload: Record<string, unknown>): FailureFacts {
  const { error } = payload;
  const message = typeof error === 'string' && error !== '' ? error : undefined;
  return { message, upstreamStatus: parseUpstreamStatus(payload) };
}

/**
 * Accessible label of the typing indicator.
 * @param handle - formatted handle, e.g. '@atlas'.
 * @returns the label.
 */
export function thinkingLabel(handle: string): string {
  return `${handle} is thinking…`;
}

/** Cause clause of the retry line, by the reason the earlier attempt failed. */
const RETRY_CAUSE: Record<RetryReason, string> = {
  rate_limited: 'The model provider is rate limiting requests.',
  server_error: 'The model provider returned an error.',
  unavailable: 'The model provider is unavailable.',
  stalled: "The model provider isn't responding.",
  other: 'The model call failed.',
};

const MS_PER_MINUTE = 60_000;

/**
 * Muted line while a model call is retried or slow.
 * @param status - the task's live step status.
 * @returns e.g. 'The model provider isn't responding. Retrying, attempt 2 of 6…' or
 *   'Waiting on the model provider, 3 min' (minutes floored, at least 1).
 */
export function statusText(status: AliveStatus): string {
  if (status.kind === 'slow') {
    const minutes = Math.max(1, Math.floor(status.waitingMs / MS_PER_MINUTE));
    return `Waiting on the model provider, ${minutes} min`;
  }
  const cause = RETRY_CAUSE[status.reason ?? 'other'];
  return `${cause} Retrying, attempt ${status.attempt} of ${status.maxAttempts}…`;
}

/**
 * What a screen reader hears for a live step status. A retry is announced once per attempt (the
 * text holds the attempt number and no clock); the wait is announced once, without its minutes.
 * @param status - the task's live step status.
 */
export function statusAnnouncement(status: AliveStatus): string {
  return status.kind === 'slow' ? 'Waiting on the model provider.' : statusText(status);
}

/** Handles the callers pass when they do not know the agent. */
const UNKNOWN_HANDLES: readonly string[] = ['The agent', 'Agent'];

/** What the card knows about the failure beyond its code. */
export interface FailureFacts {
  /** The message the platform recorded on task.failed; only a budget stop's period and limit are read from it. */
  message?: string | undefined;
  /** HTTP status the model provider answered with. */
  upstreamStatus?: number | undefined;
}

/** Status a provider answers with when the account is rate limited or its usage limit is reached. */
const RATE_LIMIT_STATUS = 429;

/** The period and limit the platform names in a budget stop: "The agent's daily spend limit of $5.00 …". */
const BUDGET_LIMIT = /\b(daily|monthly) spend limit of (\$\d+(?:\.\d+)?)/;

/** The hint of a budget card; names the period only when the recorded message does. */
function budgetHint(message: string | undefined): string {
  const [, period, amount] = (message === undefined ? null : BUDGET_LIMIT.exec(message)) ?? [];
  const raise = 'Raise the limit in the agent budget settings, then send your message again.';
  return period && amount ? `The ${period} limit of ${amount} is used up. ${raise}` : raise;
}

/** The agent's name in a sentence: 'This agent' where the caller does not know the handle. */
function agentName(handle: string): string {
  return UNKNOWN_HANDLES.includes(handle) ? 'This agent' : handle;
}

const COPY: Record<OutcomeKind, (handle: string, facts: FailureFacts) => FailureCopy> = {
  no_worker: (handle) => ({
    message: `${handle} couldn't start. The agent service may be down.`,
    action: 'retry',
  }),
  provider: (_handle, facts) => ({
    message:
      facts.upstreamStatus === RATE_LIMIT_STATUS
        ? 'The model provider is rate limiting this account or its usage limit is reached.'
        : "The model provider didn't respond.",
    action: 'retry',
  }),
  auth: () => ({
    message: "Magnet couldn't reach the model. Check the API key in Settings.",
    action: 'settings',
  }),
  output_limit: (handle) => ({
    message: `${handle} ran out of room before replying.`,
    action: 'retry',
  }),
  no_active_version: (handle) => ({
    message: `${agentName(handle)} has no active version, so it did not get your message.`,
    hint: 'Nothing was sent to it. Fix the agent, then send your message again.',
    action: 'retry',
  }),
  budget: (_handle, facts) => ({
    message: 'This agent reached its spending limit.',
    hint: budgetHint(facts.message),
    action: 'agent-budget',
  }),
  context_too_long: () => ({
    message: 'This chat is too long for the model.',
    hint: 'Type /compact to summarise older messages, or start a new chat. Sending the same message again would fail the same way.',
    action: 'none',
  }),
  too_many_tools: (handle) => ({
    message: `${agentName(handle)} has too many tools switched on, so it could not answer.`,
    hint: 'Turn off tools it does not need, or remove a setup, in the agent details. Until you do, asking again fails the same way.',
    action: 'none',
  }),
  stalled: (handle) => ({ message: `No response from ${handle}.`, action: 'retry' }),
  unknown: (handle) => ({
    message: `Something went wrong and ${handle} stopped.`,
    action: 'retry',
  }),
};

/**
 * The words of a failure card. Never contains raw error text from the backend: of the recorded
 * message only a budget stop's period and dollar limit are read.
 * @param kind - reported failure code or 'stalled'.
 * @param handle - formatted handle, e.g. '@atlas'.
 * @param facts - the recorded message and provider status, when known.
 * @returns the message and action.
 */
export function failureCopy(
  kind: OutcomeKind,
  handle: string,
  facts: FailureFacts = {},
): FailureCopy {
  return COPY[kind](handle, facts);
}

/** Failures caused by the agent's setup, not by a platform fault; their card gets the warning edge. */
const SETUP_KINDS: readonly OutcomeKind[] = ['no_active_version', 'too_many_tools'];

/**
 * The class of a failure card: a failure caused by the agent's setup gets the warning edge.
 * @param kind - reported failure code or 'stalled'.
 * @returns the class names of the card.
 */
export function failureCardClass(kind: OutcomeKind): string {
  return SETUP_KINDS.includes(kind) ? 'failure-card failure-card-config' : 'failure-card';
}

/**
 * What a screen reader hears for a failure: the message, then its hint when it has one.
 * @param kind - reported failure code or 'stalled'.
 * @param handle - formatted handle, e.g. '@atlas'.
 * @param facts - the recorded message and provider status, when known.
 * @returns one string, announced once.
 */
export function failureAnnouncement(
  kind: OutcomeKind,
  handle: string,
  facts: FailureFacts = {},
): string {
  const { message, hint } = failureCopy(kind, handle, facts);
  return hint ? message + ' ' + hint : message;
}
