import type { AliveStatus, RetryReason } from '@magnet/runtime-contracts';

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

export type FailureCode = (typeof FAILURE_CODES)[number];

export type OutcomeKind = FailureCode | 'stalled';

export type FailureAction = 'retry' | 'settings' | 'agent-budget' | 'none';

export interface FailureCopy {
  message: string;
  hint?: string;
  action: FailureAction;
}

export const CANCELLED_TEXT = 'Stopped.';

export const STILL_WORKING_TEXT = 'Still working…';

export const QUEUED_TEXT = 'Queued: waiting for the current task to finish.';

export const WAITING_TEXT = 'Waiting for your approval.';

export const QUESTION_WAIT_TEXT = 'Waiting for your answer.';

export function queuedBehindQuestionText(handle: string): string {
  return `Queued: ${handle} is waiting for your answer above.`;
}

const CLOCK_FORMAT = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

export function pausedText(since: string): string {
  const at = new Date(since);
  const time = CLOCK_FORMAT.format(Number.isNaN(at.getTime()) ? new Date() : at);
  return `Paused while you control the desktop (since ${time}). Hand back control to continue.`;
}

export const STILL_FAILING_TEXT = 'Still failing. Try again later or check service status.';

export const STILL_FAILING_AFTER = 3;

export function parseFailureCode(value: unknown): FailureCode {
  return FAILURE_CODES.find((code) => code === value) ?? 'unknown';
}

const HTTP_STATUS_MIN = 100;
const HTTP_STATUS_MAX = 599;

const TRAILING_HTTP_STATUS = /\(HTTP (\d{3})\)$/;

function validStatus(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= HTTP_STATUS_MIN &&
    value <= HTTP_STATUS_MAX
    ? value
    : undefined;
}

export function parseUpstreamStatus(payload: Record<string, unknown>): number | undefined {
  const direct = validStatus(payload.upstreamStatus);
  if (direct !== undefined) return direct;
  const error = payload.error;
  if (typeof error !== 'string') return undefined;
  const digits = TRAILING_HTTP_STATUS.exec(error.trimEnd())?.[1];
  return digits === undefined ? undefined : validStatus(Number(digits));
}

export function parseFailureFacts(payload: Record<string, unknown>): FailureFacts {
  const { error } = payload;
  const message = typeof error === 'string' && error !== '' ? error : undefined;
  return { message, upstreamStatus: parseUpstreamStatus(payload) };
}

export function thinkingLabel(handle: string): string {
  return `${handle} is thinking…`;
}

const RETRY_CAUSE: Record<RetryReason, string> = {
  rate_limited: 'The model provider is rate limiting requests.',
  server_error: 'The model provider returned an error.',
  unavailable: 'The model provider is unavailable.',
  stalled: "The model provider isn't responding.",
  other: 'The model call failed.',
};

const MS_PER_MINUTE = 60_000;

export function statusText(status: AliveStatus): string {
  if (status.kind === 'slow') {
    const minutes = Math.max(1, Math.floor(status.waitingMs / MS_PER_MINUTE));
    return `Waiting on the model provider, ${minutes} min`;
  }
  const cause = RETRY_CAUSE[status.reason ?? 'other'];
  return `${cause} Retrying, attempt ${status.attempt} of ${status.maxAttempts}…`;
}

export function statusAnnouncement(status: AliveStatus): string {
  return status.kind === 'slow' ? 'Waiting on the model provider.' : statusText(status);
}

const UNKNOWN_HANDLES: readonly string[] = ['The agent', 'Agent'];

export interface FailureFacts {
  message?: string | undefined;
  upstreamStatus?: number | undefined;
}

const RATE_LIMIT_STATUS = 429;

const BUDGET_LIMIT = /\b(daily|monthly) spend limit of (\$\d+(?:\.\d+)?)/;

function budgetHint(message: string | undefined): string {
  const [, period, amount] = (message === undefined ? null : BUDGET_LIMIT.exec(message)) ?? [];
  const raise = 'Raise the limit in the agent budget settings, then send your message again.';
  return period && amount ? `The ${period} limit of ${amount} is used up. ${raise}` : raise;
}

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

export function failureCopy(
  kind: OutcomeKind,
  handle: string,
  facts: FailureFacts = {},
): FailureCopy {
  return COPY[kind](handle, facts);
}

const SETUP_KINDS: readonly OutcomeKind[] = ['no_active_version', 'too_many_tools'];

export function failureCardClass(kind: OutcomeKind): string {
  return SETUP_KINDS.includes(kind) ? 'failure-card failure-card-config' : 'failure-card';
}

export function failureAnnouncement(
  kind: OutcomeKind,
  handle: string,
  facts: FailureFacts = {},
): string {
  const { message, hint } = failureCopy(kind, handle, facts);
  return hint ? message + ' ' + hint : message;
}
