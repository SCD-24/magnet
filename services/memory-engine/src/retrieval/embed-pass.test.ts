import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from '../config.js';
import { EMBED_DEADLINE_MS, createEmbedder, embedderOver } from './embed-client.js';
import type { EmbeddingsClient, Embedder } from './embed-client.js';
import { QUERY_DEADLINE_MS, embedQuery } from './embed-pass.js';

const USER = '01J0000000000000000000000A';
const model = {
  provider: 'openrouter',
  model: 'vendor/embed:v1',
  name: 'openrouter:vendor/embed:v1',
};

const embedderOf = (embed: Embedder['embed']): Embedder => ({ embed: vi.fn(embed) });

describe('embedQuery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the vector of the query from the wanted model with the query deadline', async () => {
    const embedder = embedderOf(async () => ({ kind: 'ok', vectors: [[0.5, 1]] }));
    expect(await embedQuery(USER, 'roadmap', { embedder, model })).toEqual([0.5, 1]);
    expect(embedder.embed).toHaveBeenCalledWith(USER, model, ['roadmap'], QUERY_DEADLINE_MS);
  });

  it('sends nothing without a wanted model or an embedder', async () => {
    const embedder = embedderOf(async () => ({ kind: 'ok', vectors: [[1]] }));
    expect(await embedQuery(USER, 'q', { embedder, model: undefined })).toBeUndefined();
    expect(await embedQuery(USER, 'q', { embedder: undefined, model })).toBeUndefined();
    expect(embedder.embed).not.toHaveBeenCalled();
  });

  it('gives up at the 1.5 s deadline', async () => {
    vi.useFakeTimers();
    const embedder = embedderOf(() => new Promise(() => undefined));
    const result = embedQuery(USER, 'q', { embedder, model });
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINE_MS - 1);
    let settled = false;
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeUndefined();
  });

  it('returns undefined on a failed or refused call', async () => {
    const thrown = embedderOf(() => Promise.reject(new Error('down')));
    const refused = embedderOf(async () => ({ kind: 'unsupported' }));
    expect(await embedQuery(USER, 'q', { embedder: thrown, model })).toBeUndefined();
    expect(await embedQuery(USER, 'q', { embedder: refused, model })).toBeUndefined();
  });
});

describe('embed client', () => {
  const clientOf = (embed: (...args: unknown[]) => Promise<unknown>) =>
    ({ embed: vi.fn(embed) }) as unknown as EmbeddingsClient & { embed: ReturnType<typeof vi.fn> };

  it('sends the user, provider, model and inputs with a 10 s deadline', async () => {
    const client = clientOf(async () => ({ vectors: [{ values: [1, 2] }] }));
    const res = await embedderOver(client).embed(USER, model, ['a']);
    expect(res).toEqual({ kind: 'ok', vectors: [[1, 2]] });
    expect(client.embed).toHaveBeenCalledWith(
      { userId: USER, provider: 'openrouter', model: 'vendor/embed:v1', inputs: ['a'] },
      { timeoutMs: EMBED_DEADLINE_MS },
    );
  });

  it('maps FailedPrecondition to unsupported and any other failure to retry', async () => {
    const refused = clientOf(() =>
      Promise.reject(new ConnectError('no_credentials', Code.FailedPrecondition)),
    );
    const down = clientOf(() => Promise.reject(new ConnectError('down', Code.Unavailable)));
    const short = clientOf(async () => ({ vectors: [] }));
    expect(await embedderOver(refused).embed(USER, model, ['a'])).toEqual({ kind: 'unsupported' });
    expect(await embedderOver(down).embed(USER, model, ['a'])).toEqual({ kind: 'retry' });
    expect(await embedderOver(short).embed(USER, model, ['a'])).toEqual({ kind: 'retry' });
  });

  it('is absent without MODEL_GATEWAY_URL', () => {
    expect(createEmbedder(configSchema.parse({}))).toBeUndefined();
    const url = configSchema.parse({ MODEL_GATEWAY_URL: 'http://model-gateway:4102' });
    expect(createEmbedder(url)).toBeDefined();
  });
});
