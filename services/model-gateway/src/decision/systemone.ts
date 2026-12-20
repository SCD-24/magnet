import { z } from 'zod';
import type { CredentialStore } from '../vault.js';
import { DecisionError, errorForStatus, throwIfTimedOut } from './types.js';
import type { DecisionInput } from './types.js';

export const DECISION_QUESTION = 'decision';
export const DECISION_INSTRUCTIONS = 'Choose the option that best fits the content.';

export type KeyStore = Pick<CredentialStore, 'get'>;

export interface SystemOneTarget {
  fetch: typeof fetch;
  url: string;
  apiKey: string;
}

export interface SystemOneAnswer {
  choice: string;
  confidence?: number;
  inputTokens: number;
  outputTokens: number;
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

export async function requireApiKey(
  store: KeyStore,
  userId: string,
  provider: string,
): Promise<string> {
  const key = await optionalApiKey(store, userId, provider);
  if (key === undefined) throw new DecisionError('not_connected');
  return key;
}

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

export function choiceBody(input: DecisionInput): object {
  const criteria = Object.fromEntries(input.options.map((o) => [o, null]));
  const question = { type: 'choice', instructions: DECISION_INSTRUCTIONS, criteria };
  return { model: input.model, state: input.state, questions: { [DECISION_QUESTION]: question } };
}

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

export async function decideSystemOne(
  target: SystemOneTarget,
  input: DecisionInput,
  signal: AbortSignal,
): Promise<SystemOneAnswer> {
  const raw = await requestJson(target, signal, choiceBody(input));
  return parseChoiceAnswer(raw, input.options);
}

export const trimSlash = (url: string): string => url.replace(/\/+$/, '');
