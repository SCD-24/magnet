import { isUserId } from '../deps.js';

/** Most options one decision may offer (TypeSafe's limit on choice criteria). */
export const MAX_DECISION_OPTIONS = 255;
/** Longest accepted option name, in characters. */
export const MAX_OPTION_CHARS = 200;
/** Longest accepted state (the content the decision is about), in characters. */
export const MAX_STATE_CHARS = 100_000;
/** Micro-dollars per US dollar. */
export const MICROS_PER_USD = 1_000_000;

/** Whose connections a decision runs on; each adapter loads that user's own credential. */
export interface DecisionAuth {
  /** Owner of the credential (user ULID). */
  userId: string;
}

/** One decision: pick exactly one of `options` for the content in `state`. */
export interface DecisionInput {
  /** Decider model id as the adapter's provider names it (chat: `provider:model`). */
  model: string;
  /** The content the decision is about; untrusted data, never instructions. */
  state: string;
  /** Allowed answers; the result is always exactly one of them. */
  options: readonly string[];
}

/** A decision's outcome and what it cost. */
export interface DecisionResult {
  /** Exactly one of the input options. */
  choice: string;
  /** Decider confidence in [0, 1], when the decider reports one. */
  confidence?: number;
  inputTokens: number;
  outputTokens: number;
  /** Cost in millionths of a US dollar; 0 when `pricingKnown` is false. */
  costUsdMicros: number;
  pricingKnown: boolean;
}

/** One model usable as a decider. */
export interface DecisionModelOut {
  provider: string;
  model: string;
  displayName: string;
}

/** A decision backend. Failures throw {@link DecisionError}. */
export interface DecisionAdapter {
  decide(auth: DecisionAuth, input: DecisionInput, signal: AbortSignal): Promise<DecisionResult>;
  /** Models this adapter can decide with for the user; empty when not connected. */
  listModels(auth: DecisionAuth): Promise<DecisionModelOut[]>;
}

/** Why a decision failed. */
export type DecisionErrorKind =
  | 'invalid_input'
  | 'not_connected'
  | 'unauthorized'
  | 'rate_limited'
  | 'overloaded'
  | 'timeout'
  | 'invalid_answer'
  | 'unavailable';

/** A failed decision; the message is the kind and never carries key material or content. */
export class DecisionError extends Error {
  constructor(
    readonly kind: DecisionErrorKind,
    readonly status?: number,
  ) {
    super(kind);
    this.name = 'DecisionError';
  }
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_RATE_LIMITED = 429;
const HTTP_OVERLOADED = 529;

/**
 * Map a non-2xx HTTP status to a decision error: 401, 429 and 529 each get their own kind.
 * @param status - the HTTP status.
 * @returns the error to throw.
 */
export function errorForStatus(status: number): DecisionError {
  if (status === HTTP_UNAUTHORIZED) return new DecisionError('unauthorized', status);
  if (status === HTTP_RATE_LIMITED) return new DecisionError('rate_limited', status);
  if (status === HTTP_OVERLOADED) return new DecisionError('overloaded', status);
  return new DecisionError('unavailable', status);
}

const isOption = (o: unknown): boolean =>
  typeof o === 'string' && o.trim() !== '' && o.length <= MAX_OPTION_CHARS;

/**
 * Validate the user id and a decision input; throws `invalid_input` on any violation.
 * @param auth - whose credential is used.
 * @param input - the decision.
 */
export function validateDecision(auth: DecisionAuth, input: DecisionInput): void {
  const { model, state, options } = input;
  const ok =
    isUserId(auth.userId) &&
    typeof model === 'string' &&
    model.trim() !== '' &&
    typeof state === 'string' &&
    state.length <= MAX_STATE_CHARS &&
    Array.isArray(options) &&
    options.length > 0 &&
    options.length <= MAX_DECISION_OPTIONS &&
    options.every(isOption) &&
    new Set(options).size === options.length;
  if (!ok) throw new DecisionError('invalid_input');
}

/**
 * Validate the user id of a model listing; throws `invalid_input` when it is not a user ULID.
 * @param auth - whose connections are listed.
 */
export function validateAuth(auth: DecisionAuth): void {
  if (!isUserId(auth.userId)) throw new DecisionError('invalid_input');
}

/**
 * Throw `timeout` when the signal has fired.
 * @param signal - the decision's abort signal.
 */
export function throwIfTimedOut(signal: AbortSignal): void {
  if (signal.aborted) throw new DecisionError('timeout');
}
