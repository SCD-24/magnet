import { isUserId } from '../deps.js';

export const MAX_DECISION_OPTIONS = 255;
export const MAX_OPTION_CHARS = 200;
export const MAX_STATE_CHARS = 100_000;
export const MICROS_PER_USD = 1_000_000;

export interface DecisionAuth {
  userId: string;
}

export interface DecisionInput {
  model: string;
  state: string;
  options: readonly string[];
}

export interface DecisionResult {
  choice: string;
  confidence?: number;
  inputTokens: number;
  outputTokens: number;
  costUsdMicros: number;
  pricingKnown: boolean;
}

export interface DecisionModelOut {
  provider: string;
  model: string;
  displayName: string;
}

export interface DecisionAdapter {
  decide(auth: DecisionAuth, input: DecisionInput, signal: AbortSignal): Promise<DecisionResult>;
  listModels(auth: DecisionAuth): Promise<DecisionModelOut[]>;
}

export type DecisionErrorKind =
  | 'invalid_input'
  | 'not_connected'
  | 'unauthorized'
  | 'rate_limited'
  | 'overloaded'
  | 'timeout'
  | 'invalid_answer'
  | 'unavailable';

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

export function errorForStatus(status: number): DecisionError {
  if (status === HTTP_UNAUTHORIZED) return new DecisionError('unauthorized', status);
  if (status === HTTP_RATE_LIMITED) return new DecisionError('rate_limited', status);
  if (status === HTTP_OVERLOADED) return new DecisionError('overloaded', status);
  return new DecisionError('unavailable', status);
}

const isOption = (o: unknown): boolean =>
  typeof o === 'string' && o.trim() !== '' && o.length <= MAX_OPTION_CHARS;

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

export function validateAuth(auth: DecisionAuth): void {
  if (!isUserId(auth.userId)) throw new DecisionError('invalid_input');
}

export function throwIfTimedOut(signal: AbortSignal): void {
  if (signal.aborted) throw new DecisionError('timeout');
}
