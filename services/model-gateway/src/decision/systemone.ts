import { z } from 'zod';
import type { CredentialStore } from '../vault.js';
import { DecisionError, errorForStatus, throwIfTimedOut } from './types.js';
import type { DecisionInput } from './types.js';

/** Name of the one question a decision asks; the answer comes back under the same name. */
export const DECISION_QUESTION = 'decision';
/** Fixed question text; nothing from a request is ever interpolated into it. */
export const DECISION_INSTRUCTIONS = 'Choose the option that best fits the content.';

/** Store read used to load the user's own api key. */
export type KeyStore = Pick<CredentialStore, 'get'>;

/** Where one System One call goes and with which key. */
export interface SystemOneTarget {
  fetch: typeof fetch;
  /** Full URL of the System One endpoint. */
  url: string;
  apiKey: string;
}

/** A parsed, option-checked System One choice answer. */
export interface SystemOneAnswer {
  choice: string;
  confidence?: number;
  inputTokens: number;
  outputTokens: number;
  /** Provider-reported charge in USD (OpenRouter `usage.cost`), when present. */
  cost?: number;
}

const answerSchema = z.object({
  type: z.literal('choice'),
  choice: z.string(),
  confidence: z.number().min(0).max(1).nullish(),
});

const responseSchema = z.object({
  answers: z.object({ [DECISION_QUESTION]: answerSchema }),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cost: z.number().nonnegative().nullish(),
  }),
});

/**
 * The user's api key for a provider, or undefined when none is stored.
 * @param store - credential store.
 * @param userId - owner (validated ULID).
 * @param provider - stored provider name.
 * @returns the api key, if connected with one.
 * @throws DecisionError unavailable when the store cannot be read.
 */
export async function optionalApiKey(
  store: KeyStore,
  userId: string,
  provider: string,
): Promise<string | undefined> {
  let cred;
  try {
    cred = await store.get(userId, provider);
  } catch {
    throw new DecisionError('unavailable');
  }
  return cred?.kind === 'api_key' ? cred.apiKey : undefined;
}

/**
 * The user's api key for a provider.
 * @param store - credential store.
 * @param userId - owner (validated ULID).
 * @param provider - stored provider name.
 * @returns the api key.
 * @throws DecisionError not_connected when no api key is stored.
 */
export async function requireApiKey(
  store: KeyStore,
  userId: string,
  provider: string,
): Promise<string> {
  const key = await optionalApiKey(store, userId, provider);
  if (key === undefined) throw new DecisionError('not_connected');
  return key;
}

/**
 * The fetch options for one System One request. `redirect: 'error'` refuses a redirect: the
 * request carries the user's api key and must not follow one to another host.
 * @param apiKey - the user's api key.
 * @param signal - abort signal for the call.
 * @param body - JSON body to POST; a GET when absent.
 * @returns the request init.
 */
function requestInit(apiKey: string, signal: AbortSignal, body: unknown): RequestInit {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const init: RequestInit = {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    signal,
    redirect: 'error',
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return init;
}

/**
 * Send one authenticated JSON request and read the JSON reply. A redirect is refused
 * (reported as `unavailable`). 401/429/529 and other non-2xx
 * statuses map through {@link errorForStatus}; an abort is `timeout`, a network failure
 * `unavailable` and an unreadable body `invalid_answer`.
 * @param target - endpoint, fetch and api key.
 * @param signal - abort signal for the whole exchange.
 * @param body - JSON body to POST; a GET when absent.
 * @returns the parsed JSON body.
 */
export async function requestJson(
  target: SystemOneTarget,
  signal: AbortSignal,
  body?: unknown,
): Promise<unknown> {
  throwIfTimedOut(signal);
  const init = requestInit(target.apiKey, signal, body);
  let res: Response;
  try {
    res = await target.fetch(target.url, init);
  } catch {
    throw new DecisionError(signal.aborted ? 'timeout' : 'unavailable');
  }
  if (!res.ok) throw errorForStatus(res.status);
  try {
    return await res.json();
  } catch {
    throw new DecisionError(signal.aborted ? 'timeout' : 'invalid_answer');
  }
}

/**
 * The System One request body: one choice question whose criteria are the options.
 * @param input - validated decision input.
 * @returns the JSON body.
 */
export function choiceBody(input: DecisionInput): object {
  const criteria = Object.fromEntries(input.options.map((o) => [o, null]));
  const question = { type: 'choice', instructions: DECISION_INSTRUCTIONS, criteria };
  return { model: input.model, state: input.state, questions: { [DECISION_QUESTION]: question } };
}

/**
 * Parse a System One reply strictly: the answer must be a choice that is exactly one of the
 * options, with well-formed usage; anything else is `invalid_answer`.
 * @param raw - the parsed JSON reply.
 * @param options - the allowed answers.
 * @returns the answer and usage.
 */
export function parseChoiceAnswer(raw: unknown, options: readonly string[]): SystemOneAnswer {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw new DecisionError('invalid_answer');
  const answer = parsed.data.answers[DECISION_QUESTION];
  const { usage } = parsed.data;
  if (!options.includes(answer.choice)) throw new DecisionError('invalid_answer');
  const out: SystemOneAnswer = {
    choice: answer.choice,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
  };
  if (typeof answer.confidence === 'number') out.confidence = answer.confidence;
  if (typeof usage.cost === 'number') out.cost = usage.cost;
  return out;
}

/**
 * Ask one choice question of a System One endpoint.
 * @param target - endpoint, fetch and api key.
 * @param input - validated decision input.
 * @param signal - abort signal (timeout).
 * @returns the option-checked answer and usage.
 */
export async function decideSystemOne(
  target: SystemOneTarget,
  input: DecisionInput,
  signal: AbortSignal,
): Promise<SystemOneAnswer> {
  const raw = await requestJson(target, signal, choiceBody(input));
  return parseChoiceAnswer(raw, input.options);
}

/**
 * Strip trailing slashes from a base URL.
 * @param url - base URL.
 * @returns the URL without trailing slashes.
 */
export const trimSlash = (url: string): string => url.replace(/\/+$/, '');
