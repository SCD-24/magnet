import { describe, expect, it, vi } from 'vitest';
import { EmbedHttpError, embedCompat, parseEmbeddings } from './embed-compat.js';

const AUTH = { kind: 'api_key', apiKey: 'sk-test' } as const;

/** The answer shape an embeddings endpoint returns. */
const answer = (items: { index: number; embedding: number[] }[], promptTokens = 5) => ({
  object: 'list',
  data: items.map((i) => ({ object: 'embedding', ...i })),
  model: 'embed-small',
  usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
});

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeFetch(res: Response) {
  return vi.fn<typeof fetch>(async () => res);
}

describe('embedCompat', () => {
  it('POSTs model and inputs to <base>/embeddings with the bearer key', async () => {
    const f = fakeFetch(jsonResponse(answer([{ index: 0, embedding: [1, 2] }])));
    const embed = embedCompat('https://api.example.test/v1/', f);
    await embed(AUTH, { model: 'm', inputs: ['hello'] });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] ?? [];
    expect(url).toBe('https://api.example.test/v1/embeddings');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      authorization: 'Bearer sk-test',
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'm', input: ['hello'] });
  });

  it('returns vectors in input order (sorted by index) and the input tokens', async () => {
    const items = [
      { index: 1, embedding: [3, 4] },
      { index: 0, embedding: [1, 2] },
    ];
    const embed = embedCompat('https://x.test', fakeFetch(jsonResponse(answer(items, 9))));
    const out = await embed(AUTH, { model: 'm', inputs: ['a', 'b'] });
    expect(out).toEqual({
      vectors: [
        [1, 2],
        [3, 4],
      ],
      inputTokens: 9,
    });
  });

  it('throws an error carrying the HTTP status on a failed answer', async () => {
    for (const status of [401, 429, 503]) {
      const embed = embedCompat('https://x.test', fakeFetch(jsonResponse({ error: {} }, status)));
      const err = await embed(AUTH, { model: 'm', inputs: ['a'] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EmbedHttpError);
      expect((err as EmbedHttpError).status).toBe(status);
    }
  });

  it('refuses an OAuth credential before any request', async () => {
    const f = fakeFetch(jsonResponse(answer([])));
    const embed = embedCompat('https://x.test', f);
    const oauth = { kind: 'oauth', accessToken: 't' } as const;
    await expect(embed(oauth, { model: 'm', inputs: ['a'] })).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('parseEmbeddings', () => {
  const bad: [string, unknown, number][] = [
    ['missing vector', answer([{ index: 0, embedding: [1] }]), 2],
    [
      'extra vector',
      answer([
        { index: 0, embedding: [1] },
        { index: 1, embedding: [2] },
      ]),
      1,
    ],
    [
      'ragged vectors',
      answer([
        { index: 0, embedding: [1, 2] },
        { index: 1, embedding: [3] },
      ]),
      2,
    ],
    [
      'duplicate index',
      answer([
        { index: 0, embedding: [1] },
        { index: 0, embedding: [2] },
      ]),
      2,
    ],
    ['empty vector', answer([{ index: 0, embedding: [] }]), 1],
    ['no data', { object: 'list' }, 1],
    ['not an object', [], 1],
  ];

  it.each(bad)('rejects %s without an HTTP status', (_name, body, count) => {
    let err: unknown;
    try {
      parseEmbeddings(body, count);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as { status?: unknown }).status).toBeUndefined();
  });

  it('reads missing usage as 0 input tokens', () => {
    const body = { data: [{ index: 0, embedding: [0.5] }] };
    expect(parseEmbeddings(body, 1)).toEqual({ vectors: [[0.5]], inputTokens: 0 });
  });
});
