import { apiKeyOf } from './openai-compat.js';
import type { EmbedReply, ProviderAdapter } from './types.js';

/** The embed method of a provider adapter. */
export type EmbedFn = NonNullable<ProviderAdapter['embed']>;

/** An embeddings endpoint failure; `.status` is the HTTP status the retry loop reads. */
export class EmbedHttpError extends Error {
  constructor(readonly status: number) {
    super(`embeddings request failed with status ${status}`);
    this.name = 'EmbedHttpError';
  }
}

interface EmbeddingItem {
  index: number;
  embedding: number[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isVector = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && Number.isFinite(x));

function toItem(v: unknown): EmbeddingItem {
  if (!isRecord(v) || !Number.isInteger(v.index) || !isVector(v.embedding)) {
    throw new Error('embeddings answer holds a malformed item');
  }
  return { index: v.index as number, embedding: v.embedding };
}

/**
 * Order the answer's vectors by `index` and check there is exactly one per input, all of one
 * length.
 */
function orderedVectors(data: unknown, count: number): number[][] {
  if (!Array.isArray(data) || data.length !== count) {
    throw new Error('embeddings answer does not hold one vector per input');
  }
  const items = data.map(toItem).sort((a, b) => a.index - b.index);
  if (items.some((item, i) => item.index !== i)) {
    throw new Error('embeddings answer indices do not match the inputs');
  }
  const dimensions = items[0]?.embedding.length;
  if (items.some((item) => item.embedding.length !== dimensions)) {
    throw new Error('embeddings answer vectors differ in length');
  }
  return items.map((item) => item.embedding);
}

function inputTokensOf(usage: unknown): number {
  const tokens = isRecord(usage) ? usage.prompt_tokens : undefined;
  return typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : 0;
}

/**
 * Parse an embeddings answer for `count` inputs.
 * @param body - the decoded JSON answer.
 * @param count - number of inputs sent.
 * @returns the vectors in input order and the billed input tokens.
 * @throws Error (without a status) when the answer is malformed.
 */
export function parseEmbeddings(body: unknown, count: number): EmbedReply {
  if (!isRecord(body)) throw new Error('embeddings answer is not an object');
  return { vectors: orderedVectors(body.data, count), inputTokens: inputTokensOf(body.usage) };
}

/**
 * The embed method for a chat-completions-compatible provider: POSTs `{model, input}` to
 * `<baseUrl>/embeddings` with the api key as bearer token.
 * @param baseUrl - the same API base the provider's chat adapter uses.
 * @param fetchImpl - fetch implementation.
 * @returns the embed method; a non-2xx answer throws {@link EmbedHttpError}.
 */
export function embedCompat(baseUrl: string, fetchImpl: typeof fetch): EmbedFn {
  const url = `${baseUrl.replace(/\/+$/, '')}/embeddings`;
  return async (auth, req) => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKeyOf(auth)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: req.model, input: req.inputs }),
    });
    if (!res.ok) throw new EmbedHttpError(res.status);
    return parseEmbeddings(await res.json(), req.inputs.length);
  };
}
