import { invalidArgument } from '@magnet/service-kit';
import { parseModelRef } from './config.js';
import { DecisionError } from './decision/types.js';
import type { DecisionAdapter, DecisionInput, DecisionResult } from './decision/types.js';

/** The decision adapters by source name (RouteModelRequest.decider prefix). */
export interface DecisionAdapters {
  typesafe: DecisionAdapter;
  openrouter: DecisionAdapter;
  chat: DecisionAdapter;
}

/** A decision source name. */
export type DecisionSource = keyof DecisionAdapters;

/** Decision sources in listing order. */
export const DECISION_SOURCES: readonly DecisionSource[] = ['typesafe', 'openrouter', 'chat'];

/** A parsed RouteModelRequest.decider: which adapter decides, with which model. */
export interface Decider {
  source: DecisionSource;
  /** Model id as the adapter takes it (chat: `provider:model`). */
  model: string;
}

const CHAT_SOURCE = 'chat';
const DECIDER_FORMAT = 'decider must be <source>:<model>';

function sourceModel(raw: string): [string, string] {
  const idx = raw.indexOf(':');
  return idx < 0 ? [raw, ''] : [raw.slice(0, idx), raw.slice(idx + 1)];
}

function chatDecider(model: string): Decider {
  try {
    parseModelRef(model);
  } catch {
    throw invalidArgument(DECIDER_FORMAT);
  }
  return { source: 'chat', model };
}

/**
 * Parse a decider: `typesafe:<model>` and `openrouter:<model>` pick those adapters;
 * `chat:<provider>:<model>` or any other `<provider>:<model>` picks the chat adapter.
 * @param raw - RouteModelRequest.decider.
 * @returns the decider, or undefined when empty (no decider: the hint rule applies).
 * @throws ConnectError InvalidArgument for a malformed decider.
 */
export function parseDecider(raw: string): Decider | undefined {
  if (raw === '') return undefined;
  const [head, rest] = sourceModel(raw);
  if (head === 'typesafe' || head === 'openrouter') {
    if (rest.trim() === '') throw invalidArgument(DECIDER_FORMAT);
    return { source: head, model: rest };
  }
  return chatDecider(head === CHAT_SOURCE ? rest : raw);
}

const escapeData = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The decision state: the brief, the granted tool names and the hint, each in its own
 * delimited block with < > & escaped. Untrusted data, never instructions.
 * @param brief - the spawned agent's brief.
 * @param tools - granted tool names.
 * @param hint - the caller's complexity hint ('' when none).
 * @returns the state text.
 */
export function decisionState(brief: string, tools: readonly string[], hint: string): string {
  return [
    `<brief>\n${escapeData(brief)}\n</brief>`,
    `<granted_tools>\n${escapeData(JSON.stringify(tools))}\n</granted_tools>`,
    `<complexity_hint>${escapeData(hint)}</complexity_hint>`,
  ].join('\n');
}

/** Outcome of one decision attempt: a result, or the reason it failed. */
export interface DecisionRun {
  result?: DecisionResult;
  /** Failure kind ('busy' when the pool was full); never content or key material. */
  error?: string;
  /** Wall-clock time spent, in ms. */
  ms: number;
}

/** Options for {@link createDecisionRunner}. */
export interface DecisionRunnerOptions {
  adapters: DecisionAdapters;
  maxConcurrency: number;
  timeoutMs: number;
  now: () => number;
}

function decideWithTimeout(
  adapter: DecisionAdapter,
  userId: string,
  input: DecisionInput,
  timeoutMs: number,
): Promise<DecisionResult> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new DecisionError('timeout'));
    }, timeoutMs);
  });
  const call = adapter.decide({ userId }, input, ctl.signal);
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

const kindOf = (err: unknown): string => (err instanceof DecisionError ? err.kind : 'unavailable');

/**
 * A decision runner with its own concurrency pool: a full pool answers `busy` at once, and
 * each decision is aborted as `timeout` after `timeoutMs`. Never throws.
 * @param opts - adapters, pool size, timeout and clock.
 * @returns a function running one decision for a user.
 */
export function createDecisionRunner(opts: DecisionRunnerOptions) {
  let inFlight = 0;
  return async (userId: string, decider: Decider, input: DecisionInput): Promise<DecisionRun> => {
    if (inFlight >= opts.maxConcurrency) return { error: 'busy', ms: 0 };
    inFlight += 1;
    const start = opts.now();
    try {
      const adapter = opts.adapters[decider.source];
      const result = await decideWithTimeout(adapter, userId, input, opts.timeoutMs);
      return { result, ms: opts.now() - start };
    } catch (err) {
      return { error: kindOf(err), ms: opts.now() - start };
    } finally {
      inFlight -= 1;
    }
  };
}
